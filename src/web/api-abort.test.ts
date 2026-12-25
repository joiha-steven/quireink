// A client that leaves before its body arrives is not a fault of this blog.
//
// Reproduced 2026-12-25 against a running instance: a POST whose connection closes mid-body
// (a reader closing the tab while the analytics beacon is in flight, a scanner that hangs up)
// made the body read throw Bun's `AbortError: The connection was closed.`. The error handler
// wrote it to the error stream with a stack, answered 500 to nobody, and put an `error` row in
// the owner's activity log. Where the body cap had touched `req.body` first, the read never
// settled at all and the request stayed pending for the life of the process.
// Needs a real socket: `app.request` has no connection to close.

import { describe, expect, it, afterAll, beforeEach, spyOn } from 'bun:test'
import { connect } from 'node:net'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-api-abort'
freshDatabase(DIR)
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createApp().fetch })
afterAll(() => {
  void server.stop(true)
  dropDatabase(DIR)
})

beforeEach(() => {
  db().run(`delete from activity_log`)
})

/** Send the head and part of a body, then hang up. */
function hangUpMidBody(path: string, head: string, partial: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const socket = connect(server.port ?? 0, '127.0.0.1', () => {
      socket.write(
        `POST ${path} HTTP/1.1\r\nhost: 127.0.0.1\r\norigin: http://127.0.0.1\r\n`
        + `content-type: application/json\r\n${head}\r\n\r\n${partial}`,
      )
      setTimeout(() => {
        socket.destroy()
        setTimeout(resolve, 150)
      }, 100)
    })
    socket.on('error', reject)
  })
}

const errorRows = (): number =>
  (db().query(`select count(*) as n from activity_log where action = 'error'`).get() as { n: number }).n

describe('a connection closed before the body arrived', () => {
  for (const [name, head, partial] of [
    ['a short body', 'content-length: 500', '{"path":"/x"'],
    ['a cut chunk', 'transfer-encoding: chunked', '10\r\n{"a"'],
  ] as const) {
    for (const path of ['/api/track', '/api/subscribe', '/webmention']) {
      it(`${path}, ${name}: nothing on the error stream, nothing in the owner's log`, async () => {
        const errors = spyOn(console, 'error').mockImplementation(() => undefined)
        const lines = spyOn(console, 'log').mockImplementation(() => undefined)
        try {
          await hangUpMidBody(path, head, partial)
          // The line is written when the handler settles, which is after the socket is gone.
          const answered = (): boolean => lines.mock.calls.some((call) => String(call[0]).startsWith(`POST ${path} `))
          for (let i = 0; i < 100 && !answered(); i += 1) await Bun.sleep(20)
          expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([])
          // Still one line for the request, like every other request.
          expect(answered()).toBe(true)
          expect(errorRows()).toBe(0)
          // And nothing left waiting on a body that will never arrive (`web/body-cap.ts`).
          expect(server.pendingRequests).toBe(0)
        } finally {
          errors.mockRestore()
          lines.mockRestore()
        }
      })
    }
  }

  // The signal alone is not the test. A handler that breaks for its own reasons AFTER the client
  // left was swallowed with it: no stack, no row, a 400 on the request line.
  it('a real fault thrown after the client left is still an error', async () => {
    const app = createApp()
    app.get('/api/slow-then-broken-for-test', async () => {
      await Bun.sleep(300)
      throw new Error('SQLITE_CORRUPT: a real fault')
    })
    const slow = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
    const errors = spyOn(console, 'error').mockImplementation(() => undefined)
    const lines = spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      await new Promise<void>((resolve, reject) => {
        const socket = connect(slow.port ?? 0, '127.0.0.1', () => {
          socket.write('GET /api/slow-then-broken-for-test HTTP/1.1\r\nhost: 127.0.0.1\r\n\r\n')
          setTimeout(() => { socket.destroy(); resolve() }, 80)
        })
        socket.on('error', reject)
      })
      const logged = (): boolean => errors.mock.calls.some((call) => String(call[0]).includes('SQLITE_CORRUPT: a real fault'))
      for (let i = 0; i < 100 && !logged(); i += 1) await Bun.sleep(20)
      expect(logged()).toBe(true)
      for (let i = 0; i < 50 && errorRows() === 0; i += 1) await Bun.sleep(10)
      expect(errorRows()).toBe(1)
      // A 500 on the request line, which the logger writes to the error stream.
      expect([...errors.mock.calls, ...lines.mock.calls].some((call) => /GET \/api\/slow-then-broken-for-test 500 /.test(String(call[0])))).toBe(true)
    } finally {
      errors.mockRestore()
      lines.mockRestore()
      void slow.stop(true)
    }
  })

  it('a handler that throws on its own is still an error', async () => {
    const errors = spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const app = createApp()
      app.get('/api/boom-for-test', () => { throw new Error('boom') })
      const res = await app.request('/api/boom-for-test')
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'Internal error' })
      expect(errors.mock.calls.some((call) => String(call[0]).includes('boom'))).toBe(true)
    } finally {
      errors.mockRestore()
    }
  })
})
