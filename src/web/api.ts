// Shared shapes for the JSON endpoints, and the one place a request gets logged.
//
// The frozen tree called `logRequest(req, status, start)` at the end of every handler,
// including inside each early return. That is a rule enforced by remembering it, and the
// failure mode is a route that silently logs nothing. Here it is middleware: a request is
// timed and logged because it went through the router, not because its handler remembered
// to. Same idea as Invariant 4 gating writes by router-group membership.

import { logSafe } from '@/utils'
import type { Context, MiddlewareHandler } from 'hono'
import { logActivityError } from '@/server/activity'
import { errorPage, notFoundPage } from '@/web/listing-page'

/**
 * A successful JSON body.
 *
 * `extra` exists for the one response whose body differs per reader (`/api/comments/me`),
 * which has to say `no-store` or a shared cache will greet strangers by someone else's
 * name. Building that response by hand instead would put a second copy of the envelope
 * below in the codebase, and the point of the envelope is that there is only one.
 */
export function json(data: unknown, status = 200, extra?: Record<string, string>): Response {
  // The ENVELOPE is load-bearing, and it went missing in the port. Every admin component
  // reads `json.success` and `json.data` — that is the frozen tree's contract and 68
  // components were written against it. Returning the bare payload type-checked, passed
  // its tests, and made the media library show "no images" over 66 of them, because
  // `j.data` was undefined and the component fell back to an empty list. A shape mismatch
  // between a server and a client that never speak the same types is exactly the failure
  // an integration test catches and a unit test cannot.
  return new Response(JSON.stringify({ success: true, data }), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', ...extra },
  })
}

/** A failure, in the one shape every client can rely on. */
export function fail(c: Context, message: string, status = 400): Response {
  return c.json({ success: false, error: message }, status as 400)
}

/**
 * A JSON body as an object, or `{}` when it is anything else.
 *
 * Every reader here wrote `(await c.req.json().catch(() => ({}))) as {…}`, which covers a body
 * that is not JSON and misses one that is: `null` parses, and the first field read off it threw.
 * `POST /api/auth/login` with the four bytes `null` was a 500, a stack on the error stream and an
 * `error` row in the owner's activity log, on twelve public routes (2026-12-25). An array, a
 * string or a number has no fields to read either, so they are `{}` too and the handler's own
 * check answers 400.
 */
export async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  const value: unknown = await c.req.json().catch(() => null)
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/**
 * The one place an unhandled error becomes a response.
 *
 * The frozen tree wrapped every handler in its own try/catch, which meant sixty-one copies
 * of the same four lines and a 500 that was silent wherever one was forgotten. Here a
 * handler is free to throw: this catches it, writes it to the error log, and returns the
 * same typed shape every other failure uses.
 *
 * The message is NOT passed through. An exception string can carry a file path, a SQL
 * fragment or a token, and none of that belongs in a response to whoever triggered it.
 *
 * What it ANSWERS WITH depends on who asked. This returned JSON to everybody, and everybody
 * includes a reader on an article: a thrown handler put `{"error":"Internal error"}` in the
 * browser window, unstyled, with no viewport meta and no way back to the site. The 404 has
 * been a real page in the site shell for exactly this reason. An API client still gets the
 * typed envelope it parses — the split is by path, the same line the router already draws.
 */
const isApi = (path: string): boolean => path.startsWith('/api/') || path === '/api'

/**
 * A path as ONE line of log text: a control character is written as the escape it was sent as.
 *
 * `c.req.path` is decoded, so `/a%00b` logged a NUL (after which GNU grep reports "Binary file
 * matches" instead of the lines) and `/x%0a[ERROR] GET / 500 1ms` logged a second line of the
 * caller's choosing (2026-12-25). C0, DEL, C1 and the two Unicode line separators; everything
 * else, Vietnamese included, is written as it is.
 */
export const logPath = logSafe

export function errorHandler(): (err: Error, c: Context) => Response | Promise<Response> {
  return (err, c) => {
    const where = `${c.req.method} ${logPath(c.req.path)}`
    // THE CLIENT LEFT, which is not this blog breaking. A body read on a connection that closed
    // under it throws `AbortError: The connection was closed.`: a reader closing the tab while the
    // beacon is in flight, a scanner hanging up mid-POST. Each one was a stack on the error stream
    // and an `error` row in the owner's activity log (2026-12-25). Nobody is left to read the
    // answer; it is a 4xx so the request line stays off the error stream too.
    // BOTH halves: the signal says the client is gone and the error says that is why this threw.
    // The signal alone also hid a handler that broke for its own reasons after the client left.
    if (c.req.raw.signal.aborted && err.name === 'AbortError') return fail(c, 'Connection closed', 400)
    console.error(`[ERROR] ${where}: ${err.message}\n${err.stack ?? ''}`)
    void logActivityError(where, err.message)
    if (isApi(c.req.path)) return c.json({ error: 'Internal error' }, 500)
    return errorPage()
  }
}

/**
 * A URL no route claims, answered by the same rule: a page for a reader, an envelope for a
 * client.
 *
 * It lives beside `errorHandler` rather than in `app.ts` so the split by path is stated
 * ONCE. The two are the same decision about the same question, and putting them in
 * different files is how they came to disagree in the first place.
 */
export function notFoundHandler(): (c: Context) => Response | Promise<Response> {
  return (c) => (isApi(c.req.path) ? c.json({ error: 'Not found' }, 404) : notFoundPage())
}

/**
 * A request whose URL cannot be read is refused here, before anything reads it.
 *
 * Bun builds `request.url` from the Host header, and a Host that names no host (`ex ample`, an
 * empty one, a port past 65535) leaves it as the bare path. The first `new URL(c.req.url)` on the
 * way then threw, and every route answered 500 with a stack on the error stream (2026-12-25).
 * It is the caller's request that is malformed, so it is a 400 and an ordinary log line.
 */
export function wellFormedUrl(): MiddlewareHandler {
  return async (c, next) => {
    if (URL.canParse(c.req.url)) return next()
    // Refused before the middleware that sets these for every other answer has run.
    c.header('Cache-Control', 'no-store')
    c.header('X-Content-Type-Options', 'nosniff')
    return isApi(c.req.path) ? fail(c, 'Bad request', 400) : c.text('Bad request', 400)
  }
}

/**
 * Time and log every request.
 *
 * Slow requests are the ones worth seeing, so the line carries the duration, and every
 * request gets a line: on a single-tenant blog the log IS the monitoring.
 *
 * ⚠️ ONLY 5xx IS AN ERROR. This said `>= 400`, which reads as thoroughness and is not:
 * a blog on the open internet is scanned continuously, every probe for `/wp-config.backup`
 * or `/.env.backup1` answers 404, and each one was written to the error stream an operator
 * greps when something is actually wrong. Measured over seven days of one live instance,
 * 2026-09-23: 29,787 lines, of which 18,483 were `[ERROR] … 404` and TWELVE were a real
 * failure. The volume is not the cost — not being able to find the twelve is.
 *
 * A 4xx still gets its line, its status and its duration. It is an answer this blog gave on
 * purpose, not a fault of its own: a refused sign-in is recorded in `activity_log`, and 5xx,
 * the one status that means this software broke, still goes to the error stream.
 */
export function requestLogger(): MiddlewareHandler {
  return async (c, next) => {
    const start = performance.now()
    await next()
    const ms = Math.round(performance.now() - start)
    const line = `${c.req.method} ${logPath(c.req.path)} ${c.res.status} ${ms}ms`
    if (c.res.status >= 500) console.error(`[ERROR] ${line}`)
    else console.log(line)
  }
}
