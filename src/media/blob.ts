// Binary storage facade — BINARIES ONLY. Text lives in Postgres (db.ts). Image
// refs are stored store-relative (e.g. `media/x.webp`) and re-expanded on read so
// the store path can change without rewriting content (Invariant 3).
//
// Storage is the local filesystem: binaries live under STORAGE_LOCAL_DIR and are
// served at /uploads by app/uploads/[...path]/route.ts. The pure URL/rewrite helpers
// below stay filesystem-free (safe in a client bundle); the IO helpers dispatch to
// the runtime's store (`@/runtime/impl/blob`) via a dynamic import() so node:fs never reaches a
// client bundle. No src file may import a cloud storage SDK (check:no-direct-blob).

const LOCAL_BASE = '/uploads' // serving-route prefix; also the public URL prefix

// Strip the `/uploads/` prefix → store-relative pathname, so stored content carries no origin
// and renders after a host change (Invariant 3).
//
// The prefix only counts where a URL BEGINS: at the start of the string, or right after
// `](` / `src="` / `href="`, mirroring how expandWith() anchors. An unanchored global
// `/uploads/` also matches mid-path in somebody else's URL, and every WordPress site
// serves its images from `/wp-content/uploads/…` — collapsing that silently rewrote
// imported posts to point at `…/wp-contentphoto.jpg`, an image that does not exist.
//
// ⚠️ AND ONLY WHAT THIS STORE HOLDS, ON THIS SITE (2026-09-30). It took `/uploads/` on ANY
// host and with any path after it. Discourse, CarrierWave and a good share of CMSes serve from
// `/uploads/` too, so `https://meta.discourse.org/uploads/default/x.png` was stored as the
// relative `default/x.png` — a broken image — and `https://other.org/uploads/media/a.pdf` read
// back as THIS site's `/uploads/media/a.pdf`, a different file. Now: only the two namespaces
// `expandWith` puts back (`media/`, `files/`), and an origin only when it is one of this site's
// own (`setOwnOrigins`). A relative `/uploads/2024/x.jpg` stays as written for the same reason.
const STORE_PREFIX = String.raw`(https?:\/\/[^/\s"')<]+)?\/uploads\/(?=(?:media|files)\/)`
const STORE_PREFIX_HEAD_RE = new RegExp(`^${STORE_PREFIX}`, 'i')
const STORE_PREFIX_MD_RE = new RegExp(`(\\]\\()${STORE_PREFIX}`, 'gi')
const STORE_PREFIX_ATTR_RE = new RegExp(`((?:src|href)=["'])${STORE_PREFIX}`, 'gi')

/** The origins this site answers at, lower-cased. Empty until the server says (client bundles: always). */
let ownOrigins = new Set<string>()

/**
 * Tell the collapse which absolute URLs are this site's own. Called by `content/settings.ts`
 * each time settings load, with the configured address and `SITE_URL`. With none known, an
 * absolute `/uploads/` URL is left as written — a link that keeps working, rather than one
 * rewritten to a file that may not be here.
 */
export function setOwnOrigins(urls: readonly string[]): void {
  const next = new Set<string>()
  for (const url of urls) {
    try { if (url) next.add(new URL(url).origin.toLowerCase()) } catch { /* not an address */ }
  }
  ownOrigins = next
}

const ours = (origin: string | undefined): boolean =>
  origin === undefined || ownOrigins.has(origin.toLowerCase())

/** Whether an absolute URL is on one of this site's own origins (the same set as above). */
export const isOwnUrl = (url: string): boolean => {
  try { return ownOrigins.has(new URL(url).origin.toLowerCase()) } catch { return false }
}

// Expand store-relative `media/`/`files/` refs to `${base}/...` (idempotent;
// external links + body text outside link/src/href positions untouched).
function expandWith(base: string, s: string): string {
  if (/^(media|files)\//.test(s)) return `${base}/${s}`
  // ⚠️ `files/` AS WELL AS `media/`, and this line said `media/` alone until 2026-09-19 while
  // the comment above it named both. `collapseBlob` strips the prefix from ANY `/uploads/…`,
  // so a post carrying `[the sheet](/uploads/files/report.pdf)` was STORED as
  // `](files/report.pdf)` and read back exactly that way: a relative href, resolved by the
  // browser against the post's own address, pointing at a file that is not there. Every
  // download link an owner wrote into a post was broken, on every install, and nothing said so
  // — a link that 404s looks like a link until somebody presses it.
  //
  // Found by a tour flow for the file card (ADR 0058), which asked for the link back after
  // switching the card off and got a path instead. The single-URL branch above always handled
  // both, which is why `FileItem.url` reads correctly everywhere and only bodies were wrong.
  return s
    .replace(/(\]\()((?:media|files)\/[^)\s]+)/g, (_m, a, p) => `${a}${base}/${p}`)
    .replace(/((?:src|href)=["'])((?:media|files)\/[^"']+)/g, (_m, a, p) => `${a}${base}/${p}`)
}

/**
 * A store path inside one library, with no `.` or `..` segment. A row is only ever made for one:
 * `media/../files/x` names a file of the other library, and its row would delete that file on a purge.
 */
export const isLibraryPath = (pathname: string, library: 'media' | 'files'): boolean =>
  pathname.startsWith(`${library}/`) && !/(?:^|\/)\.\.?(?:\/|$)/.test(pathname) && !/[\0\\]/.test(pathname)

// --- Public URL helpers (pure) ---------------------------------------------------

// Deterministic public URL for a pathname (no IO). THE public media URL.
export function blobUrl(pathname: string): string {
  return `${LOCAL_BASE}/${pathname}`
}

// Persist form: strip the store prefix → store-relative pathname. Idempotent.
export function collapseBlob(s: string): string {
  return s
    .replace(STORE_PREFIX_HEAD_RE, (all, origin?: string) => (ours(origin) ? '' : all))
    .replace(STORE_PREFIX_MD_RE, (all, lead: string, origin?: string) => (ours(origin) ? lead : all))
    .replace(STORE_PREFIX_ATTR_RE, (all, lead: string, origin?: string) => (ours(origin) ? lead : all))
}

// Render form: pathname → public URL. Idempotent; external links untouched.
export function expandBlob(s: string): string {
  return expandWith(LOCAL_BASE, s)
}

// --- Write notifications --------------------------------------------------------------

// Anything derived from the CONTENTS of the store has to know when the store changes, and
// the two functions below are the only places it can. A listener list rather than a direct
// call, because the deriving module imports this one and the reverse would be a cycle.
//
// The announcement names the file and its new size, rather than saying only that something
// happened. A listener told nothing could only throw its answer away and walk the store
// again, which on an upload of ten images is ten walks of a directory that grew by ten files.
/** One file's new size, or null when it is gone. */
export type BlobChange = { pathname: string; size: number | null }

const writeListeners = new Set<(change: BlobChange) => void>()

/** Subscribe to "the blob store changed". Currently `media/storage-stats.ts`. */
export function onBlobWrite(listener: (change: BlobChange) => void): void {
  writeListeners.add(listener)
}

function announceWrite(change: BlobChange): void {
  for (const listener of writeListeners) listener(change)
}

// --- IO helpers (server-only; local driver lazy-loaded to keep node:fs off the client) ---

/**
 * An upload's bytes, or the request's `File` that will give them when asked.
 *
 * ⚠️ A BATCH IS READ ONE FILE AT A TIME, AND THIS IS HOW. The routes read every file with
 * `arrayBuffer()` before handing the batch over — the files route in a `Promise.all` — so twenty
 * phone photos sat in memory twice at once: in the parsed form, and again as twenty buffers. On
 * Cloudflare that is a 25 MB body and a 25 MB copy of it in a 128 MB isolate, with the picture work
 * still to come. Handed the `File` instead, the batch reads each one only when its turn comes, and
 * lets it go before the next.
 */
export type UploadBody = ArrayBuffer | Blob

export const bytesOf = (body: UploadBody): Promise<ArrayBuffer> =>
  body instanceof Blob ? body.arrayBuffer() : Promise.resolve(body)

/** Bytes without reading them: a `File` knows its size. */
export const sizeOf = (body: UploadBody | Uint8Array): number => (body instanceof Blob ? body.size : body.byteLength)

// List every stored binary (pathname + size). Used for site stats and backups.
export async function listBlobs(under = ''): Promise<{ pathname: string; size: number }[]> {
  return (await import('@/runtime/impl/blob')).list(under)
}

// Upload a binary and return its public URL. `_contentType` is part of the facade
// signature but unused by the local driver (MIME is derived from the path on serve).
export async function uploadFile(
  pathname: string,
  body: ArrayBuffer | Buffer,
  _contentType: string,
  opts?: { exclusive?: boolean },
): Promise<string> {
  try {
    const url = await (await import('@/runtime/impl/blob')).put(pathname, body, opts)
    announceWrite({ pathname, size: body.byteLength })
    return url
  } catch (error) {
    // EEXIST from an exclusive write is an EXPECTED race signal (a concurrent upload
    // claimed this name first) — the caller retries a fresh name, so don't log it.
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
      console.error(`[ERROR] blob.uploadFile(${pathname}): ${(error as Error).message}`)
    }
    throw error
  }
}

// Read a binary back by pathname (used by the backup builder).
export async function readBlob(pathname: string): Promise<Buffer> {
  return (await import('@/runtime/impl/blob')).read(pathname)
}

// Delete a binary by pathname. No-op when missing (idempotent).
export async function deleteByPathname(pathname: string): Promise<void> {
  try {
    await (await import('@/runtime/impl/blob')).del(pathname)
    announceWrite({ pathname, size: null })
  } catch (error) {
    console.error(`[ERROR] blob.deleteByPathname(${pathname}): ${(error as Error).message}`)
    throw error
  }
}
