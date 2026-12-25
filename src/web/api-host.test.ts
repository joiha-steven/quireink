// A request whose Host header names no host is a 400, not a 500.
//
// Reproduced 2026-12-25 against a running instance: with `Host: ex ample`, an empty Host or
// `Host: 127.0.0.1:99999`, Bun hands the router a `request.url` that is only the path, and the
// first `new URL(c.req.url)` on the way threw. Every route answered 500 with a stack on the error
// stream and an `error` row in the owner's activity log. Needs a real socket: `app.request` always
// builds an absolute URL.

import { describe, expect, it, afterAll, beforeEach, spyOn } from 'bun:test'
import { connect } from 'node:net'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-api-host'
freshDatabase(DIR)
const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: createApp().fetch })
afterAll(() => {
  void server.stop(true)
  dropDatabase(DIR)
})

beforeEach(() => {
  db().run(`delete from activity_log`)
})

/** One raw request, and the status line, headers and body that came back. */
function send(method: string, path: string, host: string | null): Promise<{ status: number; head: string; body: string }> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    const socket = connect(server.port ?? 0, '127.0.0.1', () => {
      // latin1, so `\xff` goes out as the one byte it is and not as the two of a valid "ÿ".
      socket.write(`${method} ${path} HTTP/1.1\r\n${host === null ? '' : `host: ${host}\r\n`}connection: close\r\n\r\n`, 'latin1')
    })
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', reject)
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('latin1')
      const status = Number(/^HTTP\/1\.1 (\d+)/.exec(text)?.[1] ?? 0)
      const cut = text.indexOf('\r\n\r\n')
      resolve({ status, head: text.slice(0, cut).toLowerCase(), body: text.slice(cut + 4) })
    })
    setTimeout(() => socket.destroy(), 3000)
  })
}

describe('a Host header that names no host', () => {
  for (const host of ['ex ample', '', ' ', '[::1', '127.0.0.1:99999', 'localhost:abc', '\xff']) {
    for (const path of ['/', '/feed.xml', '/api/health', '/api/search?q=a', '/.well-known/webfinger?resource=acct:a@b', '/admin']) {
      it(`${JSON.stringify(host)} on ${path}: 400, and nothing on the error stream`, async () => {
        const errors = spyOn(console, 'error').mockImplementation(() => undefined)
        const lines = spyOn(console, 'log').mockImplementation(() => undefined)
        try {
          const res = await send('GET', path, host)
          expect(res.status).toBe(400)
          // Refused before the middleware that sets these on every other answer.
          expect(res.head).toContain('\r\ncache-control: no-store')
          expect(res.head).toContain('\r\nx-content-type-options: nosniff')
          expect(res.body).not.toMatch(/\bat \S+ \(|\.ts:\d+/)
          // The API's refusal is its typed one; a page's is plain words.
          expect(res.body).toBe(path.startsWith('/api/') ? '{"success":false,"error":"Bad request"}' : 'Bad request')
          expect(errors.mock.calls.map((call) => String(call[0]))).toEqual([])
          const rows = db().query(`select count(*) as n from activity_log where action = 'error'`).get() as { n: number }
          expect(rows.n).toBe(0)
        } finally {
          errors.mockRestore()
          lines.mockRestore()
        }
      })
    }
  }

  it('an ordinary Host is served', async () => {
    const lines = spyOn(console, 'log').mockImplementation(() => undefined)
    try {
      expect((await send('GET', '/robots.txt', 'blog.example')).status).toBe(200)
      expect((await send('GET', '/robots.txt', '[::1]:3000')).status).toBe(200)
      expect((await send('GET', '/robots.txt', 'xn--bcher-kva.example')).status).toBe(200)
    } finally {
      lines.mockRestore()
    }
  })
})
