// The request line is one line of text, whatever the path decodes to.
//
// Reproduced 2026-12-25 against a running instance: `GET /a%00b` put a NUL byte in the log, after
// which GNU grep answers "Binary file matches" instead of the lines, and `GET /a%0d%0aSet-Cookie:x=1`
// was written as two lines, the second of them the caller's own text. The log is the monitoring
// here (see `requestLogger`), so a path may not change what a line is.

import { describe, expect, it, afterAll, spyOn } from 'bun:test'
import { freshDatabase, dropDatabase } from '@/test/db'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-api-log'
freshDatabase(DIR)
afterAll(() => dropDatabase(DIR))

const app = createApp()

async function linesFor(path: string): Promise<string[]> {
  const out = spyOn(console, 'log').mockImplementation(() => undefined)
  const err = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await app.request(path)
    return [...out.mock.calls, ...err.mock.calls].map((call) => String(call[0]))
  } finally {
    out.mockRestore()
    err.mockRestore()
  }
}

describe('the request line', () => {
  for (const path of [
    '/a%00b',
    '/a%0d%0aSet-Cookie:x=1',
    '/tag/x%0a[ERROR]%20GET%20/%20500%201ms',
    '/%1b[2J%7f',
    '/api/posts/a%0ab',
    '/x%e2%80%a8y%c2%85z',
  ]) {
    it(`${path} is logged as one line with no control character`, async () => {
      const lines = await linesFor(path)
      expect(lines.length).toBe(1)
      // C0, DEL, C1, and the two separators a terminal or a log shipper also breaks a line on.
      expect(lines[0]).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/)
      expect(lines[0]).toMatch(/^GET \/.* \d{3} \d+ms$/)
    })
  }

  it('an ordinary path is logged as it was', async () => {
    expect(await linesFor('/tag/chữ-việt?page=2')).toEqual([expect.stringMatching(/^GET \/tag\/chữ-việt 404 \d+ms$/)])
  })
})
