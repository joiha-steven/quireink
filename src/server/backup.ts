// Snapshots, kept on this machine.
//
// One snapshot is the archive `archive.ts` writes — both databases as rows and the uploads tree
// (ADR 0067) — the same file the owner can download from Settings, kept in the runtime's
// snapshot store (`@/runtime/impl/archive`; on Bun a directory beside the data) instead of
// streamed to a browser. The schedule and the retention count in Settings drive it, and until
// 2026-07-29 drove nothing: 2.0 dropped Google Drive (parity exception 1) and the fields stayed
// behind pointing at a destination that no longer existed.
//
// A copy that lives beside the thing it is copying survives a bad delete, a bad restore
// and a bad migration, and does not survive the disk — so every archive written here is
// also SHIPPED, when a bucket is configured: `backup-offsite.ts` (ADR 0035) PUTs it into
// any S3-compatible store and prunes the remote copies to the same retention. The ops
// script in `scripts/ops/quire-backup.sh` remains for fleets that would rather run their
// own; `docs/backups.md` holds the map.

import { getSettings } from '@/content/settings'
import { replicateSnapshot } from '@/server/backup-offsite'
import { logActivityError } from '@/server/activity'
import { archiveStream, encryptReady, withArchiveRetry } from '@/server/archive'
import { listKept, openKept, removeKept, writeKept } from '@/runtime/impl/archive'

export { encryptReady }

export type Snapshot = {
  name: string
  size: number
  /** ISO 8601, from the file's own mtime. There is no state table; see `lastRunAt`. */
  createdAt: string
}

/**
 * `quire-2026-07-29T2040.tar.gz` — sortable, and unambiguous in a Downloads folder a year
 * later. The minute is in it because a schedule can produce more than one a day and two
 * files named for the same date would be one file.
 *
 * `.enc` when sealed, because the extension is the only thing telling somebody a year later
 * that `tar -xzf` is not going to work and what to reach for instead.
 */
export function snapshotName(now = new Date(), sealed = false, kind: SnapshotKind = 'scheduled'): string {
  const p = (n: number) => String(n).padStart(2, '0')
  // THE SECOND TOO, since 2026-09-30. Two runs inside one minute — the button pressed twice,
  // the clock and an external cron, MCP `run_backup` — wrote ONE file, and the failure path of
  // the second deleted the good first one. Names from before keep matching `isSnapshotName`.
  return `quire-${now.getUTCFullYear()}-${p(now.getUTCMonth() + 1)}-${p(now.getUTCDate())}`
    + `T${p(now.getUTCHours())}${p(now.getUTCMinutes())}${p(now.getUTCSeconds())}`
    + `${kind === 'manual' ? MANUAL_MARK : ''}.tar.gz${sealed ? '.enc' : ''}`
}

/**
 * Who took a snapshot: the schedule, or the owner pressing "Back up now" (or MCP `run_backup`).
 *
 * TWO POOLS, each pruned on its own. Pruning them together made the button the way to lose
 * the history: the reflex on seeing a damaged post is to back up at once, and with `keep: 4`
 * four presses deleted every snapshot from before the damage (2026-11-03). A snapshot taken by
 * hand now never pushes a scheduled one out; the hand-taken pool keeps its newest two.
 *
 * Carried IN THE NAME, because there is no state table (`lastRunAt`) and the off-site bucket
 * has to sort the two apart from nothing but its keys. A name from before this has no mark and
 * counts as scheduled, which is what every one of them was or was treated as.
 */
export type SnapshotKind = 'scheduled' | 'manual'
const MANUAL_MARK = '-manual'
/** How many snapshots taken by hand are kept, apart from `backups.keep`. */
export const MANUAL_KEEP = 2

export const snapshotKind = (name: string): SnapshotKind =>
  name.includes(`${MANUAL_MARK}.tar.gz`) ? 'manual' : 'scheduled'

/**
 * The names to delete once `name` is written: the older ones of ITS pool past that pool's count.
 * Newest-first input. Shared with `backup-offsite.ts`, so the bucket is pruned by the same rule.
 */
export function prunable(names: string[], kind: SnapshotKind, keep: number): string[] {
  const limit = kind === 'manual' ? MANUAL_KEEP : Math.max(1, keep)
  return names.filter((n) => snapshotKind(n) === kind).slice(limit)
}

/**
 * A name this module produced, and nothing else.
 *
 * Every route that takes a snapshot name goes through here. The name arrives in a query
 * string, and without this a `..` in it reads or deletes a file anywhere the process can
 * reach. An allowlist pattern rather than a check for `..`, because normalising a path and
 * then trusting it is how that check gets got.
 */
/**
 * ⚠️ AND IT IS THREE THINGS AT ONCE, which is why `.enc` had to be added here in the same
 * breath it was added to the name. It is the path-traversal allowlist for the download and
 * delete routes, AND the filter `backup-offsite.ts` prunes the bucket with. Miss the new
 * extension there and remote retention matches nothing, for ever, with no error anywhere:
 * `replicateSnapshot` swallows its failures by design, so the bucket would simply grow.
 */
export const isSnapshotName = (name: string): boolean =>
  /^quire-\d{4}-\d{2}-\d{2}T\d{4}(\d{2})?(-manual)?\.tar\.gz(\.enc)?$/.test(name)

/** Newest first. An unreadable or absent store is an empty list, not an error. */
export async function listSnapshots(): Promise<Snapshot[]> {
  const found = (await listKept())
    .filter((f) => isSnapshotName(f.name))
    .map((f) => ({ name: f.name, size: f.size, createdAt: new Date(f.mtimeMs).toISOString() }))
  // By NAME, which is the time it was taken. An mtime sort would reorder the list after a
  // file copy or a restore touched it.
  return found.sort((a, b) => b.name.localeCompare(a.name))
}

/** When the last snapshot was taken, or null. Derived, so there is no state to go stale. */
export async function lastRunAt(): Promise<string | null> {
  return (await listSnapshots())[0]?.createdAt ?? null
}

/**
 * Take one snapshot and prune to the retention count.
 *
 * Pruned AFTER the new one is written, not before. Pruning first would use less peak disk
 * and would delete a good backup to make room for one that then failed.
 */
/** The run in progress, which every other caller joins rather than racing. */
let running: Promise<Snapshot> | null = null
/** Set once the owner has confirmed deleting this blog from Cloudflare (`stopBackups`). */
let stopped = false

/**
 * The last run that failed, until one succeeds.
 *
 * ⚠️ IN MEMORY, AND `backupOverdue` IS WHY THAT IS ENOUGH. There is no state table (`lastRunAt`),
 * and a restart forgets this. A schedule that is still failing fails again two minutes after the
 * restart and sets it again; one that never gets to run at all is caught by the snapshot's own
 * age, which survives everything. Until 2026-12-25 neither existed: a scheduled backup that
 * failed left "Last run: <an old date>" on the card with no lamp, so the only sign that the
 * copies had stopped was a date nobody had a reason to read twice.
 */
export type BackupFailure = { at: string; message: string }
let lastFailure: BackupFailure | null = null
export const lastBackupFailure = (): BackupFailure | null => lastFailure

/**
 * What went wrong, in a line the log can hold.
 *
 * Bun reports a refused open as `EACCES: permission denied, open '<1,024 NUL bytes>'` when the
 * file was being written through a sink (measured 2026-12-25, Bun 1.3.14): the server log grew a
 * kilobyte of NULs and the activity row was cut at the first one, so neither named a file. The
 * NULs go, and the snapshot being written is named instead, which is the half this module knows.
 */
export function failureText(error: unknown, name: string): string {
  // …and the empty quotes they leave behind, which read as a file with no name.
  const said = (error instanceof Error ? error.message : String(error)).replace(/\0+/g, '').replace(/\s*''$/, '').trim()
  return `writing ${name} to the snapshot store: ${said || 'unknown error'}`
}

/** `manual` unless the schedule says otherwise: every caller but `maybeRunBackup` is a person. */
export function runBackup(kind: SnapshotKind = 'manual'): Promise<Snapshot> {
  if (stopped) return Promise.reject(new Error('backups are stopped: this blog is being deleted'))
  // ONE AT A TIME. The button, the clock, an external cron and MCP `run_backup` each started
  // their own, and two at once opened and truncated the same file.
  running ??= takeSnapshot(kind).finally(() => { running = null })
  return running
}

/** How long past its interval a scheduled snapshot may be before the card says so. */
const OVERDUE_GRACE_MS = 3 * 3_600_000

/**
 * The schedule is on and its newest snapshot is older than the interval allows.
 *
 * The clock asks every hour and two minutes after a start, so three hours past due is not a
 * machine that was asleep: it is a schedule that is not producing copies. Derived from the
 * files, like `lastRunAt`, so it is true after a restart and on a runtime that forgets memory.
 */
export function backupOverdue(
  backups: { enabled: boolean; intervalDays: number }, snapshots: Snapshot[], now = Date.now(),
): boolean {
  if (!backups.enabled) return false
  const last = snapshots.find((s) => snapshotKind(s.name) === 'scheduled')?.createdAt
  return last !== undefined && now - Date.parse(last) > backups.intervalDays * 86_400_000 + OVERDUE_GRACE_MS
}

/**
 * No more snapshots in this process, and the one being written, if any, finished first.
 *
 * For leaving Cloudflare (`web/admin/cloudflare-update.ts`): the Worker empties the bucket and
 * then deletes it, and a snapshot the clock started meanwhile landed in the emptied bucket and
 * made Cloudflare refuse the delete as "not empty" — measured 2026-10-03 against a real account,
 * on a blog whose first alarm after an update fell in that minute. Waiting here, before the owner's
 * confirmation is answered, means nothing of this blog is still writing when the emptying starts.
 */
export async function stopBackups(): Promise<void> {
  stopped = true
  await running?.catch(() => undefined)
}

async function takeSnapshot(kind: SnapshotKind): Promise<Snapshot> {
  const settings = await getSettings()
  const name = snapshotName(new Date(), encryptReady(settings), kind)
  // All or nothing (`ArchivePort.writeKept`): a failure leaves neither this name nor a half-written
  // file behind. A half-written archive is worse than none: it counts towards retention and it
  // looks like a backup until the day someone opens it.
  let size: number
  try {
    size = await withArchiveRetry(async () => writeKept(name, await archiveStream(settings)))
  } catch (error) {
    // Every door fails through here: the clock, the button, MCP `run_backup`.
    lastFailure = { at: new Date().toISOString(), message: failureText(error, name) }
    throw new Error(lastFailure.message, { cause: error })
  }
  lastFailure = null

  const { keep } = (await getSettings()).backups
  for (const old of prunable((await listSnapshots()).map((s) => s.name), kind, keep)) {
    await removeKept(old)
  }

  // And off the machine (ADR 0035): every snapshot the schedule or the button writes is
  // also PUT into the configured bucket. Awaited, so the cron tick's report is truthful —
  // but a bucket outage never fails the backup; the archive above is already kept.
  const kept = await openKept(name)
  if (kept) await replicateSnapshot(name, kept)

  return { name, size, createdAt: new Date().toISOString() }
}

export async function deleteSnapshot(name: string): Promise<boolean> {
  if (!isSnapshotName(name)) return false
  await removeKept(name)
  return true
}

/**
 * The cron entry: run only when enabled and only when one is due.
 *
 * "Due" is measured from the newest scheduled snapshot on disk rather than from a recorded run time,
 * so deleting every snapshot asks for a fresh one and a restored machine does not think it
 * already has today's.
 */
export async function maybeRunBackup(): Promise<{ ran: boolean; name?: string; error?: string }> {
  const { backups } = await getSettings()
  if (!backups.enabled || stopped) return { ran: false }

  // From the newest SCHEDULED snapshot: one taken by hand is not the schedule's, and counting it
  // would let a habit of pressing the button hold the schedule off for ever.
  const last = (await listSnapshots()).find((s) => snapshotKind(s.name) === 'scheduled')?.createdAt
  if (last && Date.now() - Date.parse(last) < backups.intervalDays * 86_400_000) {
    return { ran: false }
  }

  try {
    const { name } = await runBackup('scheduled')
    return { ran: true, name }
  } catch (error) {
    // Reported, not thrown: a failed backup must not take the rest of the cron tick with it.
    // AND REPORTED WHERE THE OWNER LOOKS. A console line reaches a server log nobody reads on a
    // blog; the off-site copy has always written its failures to the activity log, and the
    // scheduled one did not, so a backup could stop for weeks with nothing on any screen.
    console.error(`[ERROR] backup.scheduled: ${(error as Error).message}`)
    void logActivityError('scheduled backup', (error as Error).message)
    return { ran: false, error: (error as Error).message }
  }
}
