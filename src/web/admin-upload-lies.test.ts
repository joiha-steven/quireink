// Uploads that lie about themselves (audit 2026-12-25): a file with no bytes, and a register
// call whose path steps sideways out of its own library.
import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { rmSync } from 'node:fs'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'
import { createUser } from '@/auth/users'
import { COOKIE_NAME, createSession } from '@/auth/sessions'
import { resetSecretCache } from '@/auth/secret'
import { resetLimits } from '@/server/rate-limit'
import { payload } from '@/test/api'

const DIR = './.tmp/test-admin-upload-lies'
const STORE = './.tmp/test-admin-upload-lies-store'
process.env.STORAGE_LOCAL_DIR = STORE
try { rmSync(STORE, { recursive: true, force: true }) } catch { /* first run */ }
freshDatabase(DIR)
afterAll(() => {
  dropDatabase(DIR)
  try { rmSync(STORE, { recursive: true, force: true }) } catch { /* test hygiene only */ }
})

const app = createApp()
let cookie = ''

beforeEach(async () => {
  for (const t of ['sessions', 'users', 'media', 'files', 'activity_log', 'settings', 'server_secrets']) {
    db().run(`delete from ${t}`)
  }
  resetSecretCache()
  resetLimits()
  const user = await createUser({ username: 'owner', email: 'o@example.com', password: 'wandering violet cassette' })
  cookie = `${COOKIE_NAME}=${createSession(user.id).token}`
})

const asOwner = (path: string, init: RequestInit = {}) =>
  app.request(path, {
    ...init,
    headers: { cookie, 'sec-fetch-site': 'same-origin', ...(init.headers as Record<string, string> ?? {}) },
  })

const postJson = (path: string, data: unknown) =>
  asOwner(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) })

const send = (path: string, name: string, bytes: string, type: string) => {
  const form = new FormData()
  form.append('file', new File([bytes], name, { type }), name)
  return asOwner(path, { method: 'POST', body: form })
}

describe('a file with no bytes', () => {
  // Bun's multipart parser hands an empty part over without its name, so the handlers that read
  // the name threw: a 500 where every other refusal on these routes is a sentence.
  it('is refused by name on the attachment and font routes, not answered with a 500', async () => {
    for (const [path, name, type] of [
      ['/api/files/attach', 'zero.pdf', 'application/pdf'],
      ['/api/files/font', 'zero.woff2', 'font/woff2'],
    ] as const) {
      const res = await send(path, name, '', type)
      expect(res.status).toBe(400)
      expect(await res.json()).toMatchObject({ error: 'empty_file' })
    }
    expect((await payload<unknown[]>(asOwner('/api/files'))).length).toBe(0)
  })

  it('refuses the whole attachment batch when one of its files is empty', async () => {
    const form = new FormData()
    form.append('file', new File(['hello'], 'a.txt', { type: 'text/plain' }), 'a.txt')
    form.append('file', new File([], 'b.txt', { type: 'text/plain' }), 'b.txt')
    expect((await asOwner('/api/files/attach', { method: 'POST', body: form })).status).toBe(400)
    expect((await payload<unknown[]>(asOwner('/api/files'))).length).toBe(0)
  })
})

describe('registering a path that steps out of its library', () => {
  it('makes no media row for a file reached through `..`', async () => {
    const added = await payload<Array<{ url: string }>>(send('/api/files/attach', 'page.html', '<p>x</p>', 'text/html'))
    expect(added[0]!.url).toBe('/uploads/files/page.html')
    const res = await postJson('/api/media/register', { items: [{ url: 'media/../files/page.html', filename: 'x' }] })
    expect(await payload<unknown[]>(res)).toEqual([])
    expect(db().query(`select count(*) as n from media`).get()).toEqual({ n: 0 })
  })

  it('makes no files row for one either', async () => {
    const res = await postJson('/api/files/register', {
      items: [{ url: 'files/../media/a.png', filename: 'x', size: 1, contentType: 'image/png' }],
    })
    expect(await payload<unknown[]>(res)).toEqual([])
    expect(db().query(`select count(*) as n from files`).get()).toEqual({ n: 0 })
  })
})
