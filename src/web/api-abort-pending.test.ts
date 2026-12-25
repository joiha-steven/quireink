// Nothing stays pending after a client hangs up mid-body, on any kind of route that reads one.
//
// A blog runs for months. Reproduced 2026-12-25 on Bun 1.3.14: once something has touched
// `request.body`, a body read whose client has gone never settles, so the request is held for the
// life of the process; `server.pendingRequests` went up by one per hang-up and never came down.
// The size cap did exactly that on every route it guards (`web/body-cap.ts`). This walks one route
// of each kind, ten hang-ups each way, and holds the count to zero.

import { describe, expect, it, afterAll, spyOn } from 'bun:test'
import { connect } from 'node:net'
import { freshDatabase, dropDatabase } from '@/test/db'
import { createUser } from '@/auth/users'
import { COOKIE_NAME, createSession } from '@/auth/sessions'
import { resetLimits } from '@/server/rate-limit'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-api-abort-pending'
freshDatabase(DIR)
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createApp().fetch })
afterAll(() => {
  void server.stop(true)
  dropDatabase(DIR)
})

const N = 10
const JSON_TYPE = 'application/json'
const FORM_TYPE = 'multipart/form-data; boundary=xx'
const FORM_PART = '--xx\r\ncontent-disposition: form-data; name="file"; filename="a.png"\r\ncontent-type: image/png\r\n\r\n\x89PNG'

/** The head and the start of a body, then the socket is destroyed. */
function hangUp(method: string, path: string, type: string, framing: string, partial: string, cookie: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(server.port ?? 0, '127.0.0.1', () => {
      socket.write(
        `${method} ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\norigin: http://127.0.0.1\r\n`
        + (cookie ? `cookie: ${cookie}\r\n` : '')
        + `content-type: ${type}\r\n${framing}\r\n\r\n${partial}`,
        'latin1',
      )
      setTimeout(() => {
        socket.destroy()
        resolve()
      }, 40)
    })
    socket.on('error', reject)
  })
}

async function settled(): Promise<number> {
  for (let i = 0; i < 150 && server.pendingRequests > 0; i += 1) await Bun.sleep(20)
  return server.pendingRequests
}

type Route = readonly [kind: string, method: string, path: string, type: string, partial: string]

async function walk(routes: readonly Route[], cookie: string): Promise<Record<string, number>> {
  const left: Record<string, number> = {}
  const errors = spyOn(console, 'error').mockImplementation(() => undefined)
  const lines = spyOn(console, 'log').mockImplementation(() => undefined)
  try {
    for (const [kind, method, path, type, partial] of routes) {
      for (const [framing, body] of [
        ['content-length: 4000', partial],
        ['transfer-encoding: chunked', `400\r\n${partial}`],
      ] as const) {
        resetLimits()
        await Promise.all(Array.from({ length: N }, () => hangUp(method, path, type, framing, body, cookie)))
        left[`${kind}: ${method} ${path}, ${framing.split(':')[0]}`] = await settled()
      }
    }
  } finally {
    errors.mockRestore()
    lines.mockRestore()
  }
  return left
}

const zero = (routes: readonly Route[]): Record<string, number> =>
  Object.fromEntries(routes.flatMap(([kind, method, path]) => ['content-length', 'transfer-encoding'].map((f) => [`${kind}: ${method} ${path}, ${f}`, 0])))

// In this order: the setup routes answer only while nobody owns the blog.
const UNCLAIMED: readonly Route[] = [
  ['setup, JSON', 'POST', '/api/setup/claim', JSON_TYPE, '{"username":"o"'],
  ['restore, one upload', 'POST', '/setup/restore', FORM_TYPE, FORM_PART],
  ['restore, opening a staged one', 'POST', '/setup/restore/parts', JSON_TYPE, '{"size":1'],
  ['restore, one part', 'PUT', '/setup/restore/parts/abc/1', 'application/octet-stream', 'bytes'],
]
const STRANGER: readonly Route[] = [
  ['size-capped JSON', 'POST', '/api/track', JSON_TYPE, '{"path":"/x"'],
  ['size-capped JSON', 'POST', '/api/comments', JSON_TYPE, '{"slug":"x"'],
  ['size-capped JSON', 'POST', '/api/subscribe', JSON_TYPE, '{"email":"a'],
  ['JSON', 'POST', '/api/auth/login', JSON_TYPE, '{"username":"o"'],
  ['form', 'POST', '/webmention', 'application/x-www-form-urlencoded', 'source=http'],
  ['owner route, no session', 'POST', '/api/media/upload', FORM_TYPE, FORM_PART],
]
const OWNER: readonly Route[] = [
  ['JSON', 'POST', '/api/posts', JSON_TYPE, '{"title":"x"'],
  ['JSON', 'POST', '/api/posts/x/autosave', JSON_TYPE, '{"content":"x'],
  ['multipart upload', 'POST', '/api/media/upload', FORM_TYPE, FORM_PART],
  ['multipart upload', 'POST', '/api/files/upload', FORM_TYPE, FORM_PART],
  ['multipart import', 'POST', '/api/import/archive', FORM_TYPE, FORM_PART],
  ['multipart import', 'POST', '/api/import/wordpress', FORM_TYPE, FORM_PART],
]

describe(`${N} hang-ups mid-body leave nothing pending`, () => {
  it('on a blog nobody owns yet: the setup and restore routes', async () => {
    expect(await walk(UNCLAIMED, '')).toEqual(zero(UNCLAIMED))
  }, 60_000)

  it('from a stranger: capped JSON, plain JSON, a form, and an owner route refused', async () => {
    expect(await walk(STRANGER, '')).toEqual(zero(STRANGER))
  }, 60_000)

  it('from the owner: JSON saves, uploads and imports', async () => {
    const user = await createUser({ username: 'owner', email: 'o@example.com', password: 'wandering violet cassette' })
    const cookie = `${COOKIE_NAME}=${createSession(user.id).token}`
    expect(await walk(OWNER, cookie)).toEqual(zero(OWNER))
  }, 60_000)
})
