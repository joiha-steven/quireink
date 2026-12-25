// Webmention (W3C), both ways (ADR 0046).
//
// OUT: when a clip is published, its source is told — `source` is the note's own address,
// `target` the page the passage came from. The endpoint is discovered the way the spec
// says: a `Link` header, then a `<link>` or `<a>` with `rel="webmention"`, resolved against
// the page. Fire-and-forget from the write paths: a save never waits on somebody else's
// server, and a failure is a log line, not an error the owner sees.
//
// IN: `POST /webmention` takes a source and a target, answers 202 at once, and verifies in
// the background — the source is fetched through the SSRF guard and must actually link to
// the target. What is kept is small: the two URLs, when, and — when the source is a Quire
// Ink clip — the passage it kept, so the owner can ask which sentence readers keep most.
// Nothing is shown on the public page; a mention is the owner's to read.

import { readTextCapped, safeFetch } from '@/server/safe-fetch'
import { all, one, run } from '@/store/query'
import { nowMs, toIso } from '@/store/db'
import type { Note } from '@/types'
import { logSafe, stripTags } from '@/utils'

type Fetcher = (url: string, init?: RequestInit) => Promise<Response>

/**
 * How much of somebody else's page this server will hold while looking for one link.
 *
 * Both directions read to it through `readTextCapped`, which stops the stream here. It used
 * to be a `.slice()` applied AFTER `res.text()` had read the whole body, so the number
 * described what was inspected and not what was in memory, and `/webmention` is a door
 * anybody may knock on: the URL fetched is the caller's choice.
 */
const MAX_PAGE_BYTES = 512_000

/**
 * A URL this endpoint will accept, shape and LENGTH.
 *
 * The length cap is not decoration. Every distinct `source` is its own row, the endpoint is
 * public, and nothing here validated size: a long string in that field was a way to grow
 * somebody else's database with one request each. 2048 is the practical ceiling every
 * browser and proxy already enforces on a URL, so nothing real is refused by it.
 */
const MAX_URL_LEN = 2048

const isHttp = (v: string) => v.length <= MAX_URL_LEN && /^https?:\/\/\S+$/i.test(v)

/** The `rel="webmention"` endpoint a page advertises, or null. Header first, then markup. */
export function discoverEndpoint(html: string, linkHeader: string | null, base: string): string | null {
  const resolve = (href: string): string | null => {
    try { return new URL(href, base).toString() } catch { return null }
  }
  if (linkHeader) {
    for (const part of linkHeader.split(',')) {
      const m = /<([^>]+)>\s*;([^,]*)/.exec(part)
      if (m && /rel\s*=\s*"?[^",;]*\bwebmention\b/i.test(m[2]!)) return resolve(m[1]!.trim())
    }
  }
  const tags = html.match(/<(?:link|a)\b[^>]*>/gi) ?? []
  for (const tag of tags) {
    const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
    const relValue = rel ? (rel[1] ?? rel[2] ?? rel[3] ?? '') : ''
    if (!/\bwebmention\b/i.test(relValue)) continue
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
    const hrefValue = href ? (href[1] ?? href[2] ?? href[3] ?? '') : ''
    if (hrefValue) return resolve(hrefValue)
  }
  return null
}

export async function sendWebmention(
  source: string, target: string, fetcher: Fetcher = safeFetch,
): Promise<'sent' | 'no-endpoint' | 'failed'> {
  try {
    const page = await fetcher(target, { headers: { accept: 'text/html' } })
    const html = page.ok ? await readTextCapped(page, MAX_PAGE_BYTES) : ''
    const endpoint = discoverEndpoint(html, page.headers.get('link'), target)
    if (!endpoint) return 'no-endpoint'
    const res = await fetcher(endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ source, target }).toString(),
    })
    return res.ok || res.status === 202 ? 'sent' : 'failed'
  } catch {
    return 'failed'
  }
}

/** After a note is saved: a published clip tells its source. Never awaited by a save. */
export function afterNoteSaved(meta: Note, site: string): void {
  if (!meta.sourceUrl || meta.status !== 'published' || !site) return
  void sendWebmention(`${site}/notes/${meta.slug}`, meta.sourceUrl).then((r) => {
    if (r === 'failed') console.error(`[ERROR] webmention: could not reach ${logSafe(meta.sourceUrl ?? '')}`)
  })
}

// ----- receiving ---------------------------------------------------------------------

export type Mention = {
  id: number
  source: string
  target: string
  quote: string
  status: 'pending' | 'verified' | 'failed'
  receivedAt: string
  verifiedAt?: string
}

type Row = { id: number; source: string; target: string; quote: string | null; status: Mention['status']; received_at: number; verified_at: number | null }

const rowToMention = (r: Row): Mention => ({
  id: r.id, source: r.source, target: r.target, quote: r.quote ?? '', status: r.status,
  receivedAt: toIso(r.received_at), verifiedAt: r.verified_at ? toIso(r.verified_at) : undefined,
})

/**
 * Take a mention in. Returns the row id to verify, or a reason it was refused. The target
 * must be on THIS site: a mention of some other site is not ours to hold.
 */
export function receiveWebmention(source: string, target: string, site: string): number | 'invalid' {
  if (!isHttp(source) || !isHttp(target) || source === target) return 'invalid'
  if (!site || !(target === site || target.startsWith(`${site}/`))) return 'invalid'
  const now = nowMs()
  // ⚠️ ONE ROW PER SOURCE AND TARGET, and a verified one stays verified on being sent again. It was
  // one row per source: re-sent with another target, a verified mention was overwritten and set
  // back to pending, failed its check against the new target, and was swept a month later — by
  // anybody, since this door is open by protocol. A row that never verified waits for its check.
  run(
    `insert into webmentions (source, target, status, received_at) values (?, ?, 'pending', ?)
     on conflict(source, target) do update set received_at = excluded.received_at,
       status = case when status = 'verified' then status else 'pending' end`,
    source, target, now,
  )
  return one<{ id: number }>(`select id from webmentions where source = ? and target = ?`, source, target)!.id
}

/** The passage a Quire Ink clip kept, read off its page; '' for any other source. */
export function keptPassage(html: string): string {
  // The opening, then its `</p>` looked for ONCE: as one regex, a quote opened again and again
  // and never closed was searched to the end from every opening (3.0 s for 512 KB). No close after
  // the first opening means none after any later one either.
  const open = /<blockquote class="note-quote[^"]*">\s*<p>/i.exec(html)
  if (!open) return ''
  const from = open.index + open[0].length
  const close = /<\/p>/gi
  close.lastIndex = from
  const end = close.exec(html)
  if (!end) return ''
  // Entities first, `&amp;` last of all, so `&amp;lt;` comes out as the text `&lt;` and not as
  // a `<`. Then every tag: the passage was escaped text on its page, so a `<` that survives
  // decoding is markup somebody wrote into the quote, not prose to keep.
  const text = html.slice(from, end.index).replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'").replace(/&amp;/g, '&')
  return stripTags(text).replace(/\s+/g, ' ').trim().slice(0, 4000)
}

/** Fetch the source and confirm it links to the target; record what was found. */
export async function verifyMention(id: number, fetcher: Fetcher = safeFetch): Promise<Mention | null> {
  const row = one<Row>(`select * from webmentions where id = ?`, id)
  if (!row) return null
  let status: Mention['status'] = 'failed'
  let quote = ''
  // Whether the source ANSWERED: a page without the link, or 410 Gone, which is how the protocol
  // says a mention is withdrawn. Anything else (a timeout, a 5xx, a 404 from a site mid-move) says
  // nothing about the link, and a mention already verified keeps that, since the check is one
  // anybody can set off by sending the mention again.
  let answered = false
  try {
    const res = await fetcher(row.source, { headers: { accept: 'text/html' } })
    if (res.ok) {
      answered = true
      const html = await readTextCapped(res, MAX_PAGE_BYTES)
      if (html.includes(row.target)) {
        status = 'verified'
        quote = keptPassage(html)
      }
    } else if (res.status === 410) {
      answered = true
    }
  } catch {
    status = 'failed'
  }
  if (!answered && row.status === 'verified') return rowToMention(row)
  // To the mention this was STARTED for. The fetch can take 15 s, and a backup loaded meanwhile
  // puts the archive's own mention under the same id: matched by id alone, a stranger's late
  // answer rewrote a restored mention's quote and left it verified (2026-12-25).
  run(`update webmentions set status = ?, quote = ?, verified_at = ? where id = ? and source = ? and target = ?`,
    status, quote || null, status === 'verified' ? nowMs() : null, id, row.source, row.target)
  const after = one<Row>(`select * from webmentions where id = ? and source = ? and target = ?`, id, row.source, row.target)
  return after ? rowToMention(after) : null
}

export function listMentions(limit = 200): Mention[] {
  return all<Row>(`select * from webmentions order by received_at desc limit ?`, limit).map(rowToMention)
}

/** Which passages on which pages readers keep most: verified mentions with a quote, counted. */
export function mostKept(limit = 20): { target: string; quote: string; count: number }[] {
  return all<{ target: string; quote: string; count: number }>(
    `select target, quote, count(*) as count from webmentions
      where status = 'verified' and quote is not null and quote != ''
      group by target, quote order by count desc, max(received_at) desc limit ?`, limit,
  )
}

/** A mention that never verified is noise; one that did is the owner's, and kept. */
const UNVERIFIED_TTL_MS = 30 * 24 * 60 * 60 * 1000
/** Rows kept at all, newest first. `listMentions` shows 200, so this is years of real ones. */
const MAX_ROWS = 5000

/**
 * Retention for `webmentions`, run from the tick.
 *
 * The table had none, and it is written by an endpoint that takes no credentials: one row
 * per distinct source URL, 20 a minute per address, kept for ever. The activity log was in
 * the same position and for the same reason ("anybody could grow this blog's database one
 * slow guess at a time"); this is the same answer.
 *
 * Two rules rather than one age: a verified mention is a fact about the owner's own pages
 * and should not expire on a timer, while a row that has sat unverified for a month is a
 * fetch that failed, and there is nothing to come back for.
 */
export function sweepWebmentions(now = nowMs()): number {
  try {
    const stale = run(
      `delete from webmentions where status != 'verified' and received_at < ?`,
      now - UNVERIFIED_TTL_MS,
    ).changes
    const over = run(
      `delete from webmentions where id in (
         select id from webmentions order by received_at desc limit -1 offset ?)`,
      MAX_ROWS,
    ).changes
    return stale + over
  } catch (error) {
    console.error(`[ERROR] webmention.sweep: ${(error as Error).message}`)
    return 0
  }
}
