// An archive from an earlier release stores the excerpt it derived under the former summary
// rule. The import must still read that as derived, and keep a typed excerpt as typed.
import { describe, it, expect, beforeEach, afterAll } from 'bun:test'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'
import { createUser } from '@/auth/users'
import { COOKIE_NAME, createSession } from '@/auth/sessions'
import { resetSecretCache } from '@/auth/secret'
import { resetLimits } from '@/server/rate-limit'
import { getPost } from '@/content/posts'
import { ZipWriter } from '@/import/zip-write'

const DIR = './.tmp/test-admin-import-excerpt'
freshDatabase(DIR)

afterAll(() => {
  dropDatabase(DIR)
})

const app = createApp()
let cookie = ''

beforeEach(async () => {
  for (const t of ['sessions', 'users', 'posts', 'post_terms', 'activity_log', 'settings', 'server_secrets', 'redirects']) {
    db().run(`delete from ${t}`)
  }
  resetSecretCache()
  resetLimits()
  const user = await createUser({ username: 'hung', email: 'h@example.com', password: 'wandering violet cassette' })
  cookie = `${COOKIE_NAME}=${createSession(user.id).token}`
})

const BODY = 'C# is good, see issue #12 and snake_case'

/** Import a Quire Ink archive holding one published post with this stored excerpt. */
const importPost = async (excerpt: string) => {
  const parts: Uint8Array<ArrayBuffer>[] = []
  const zip = new ZipWriter({ write: (b) => parts.push(new Uint8Array(b)) })
  zip.addText('site.json', '{}')
  zip.addText(
    'posts/sharp.md',
    `---\ntitle: "Sharp"\nslug: "sharp"\ndate: "2020-01-01T00:00:00.000Z"\nstatus: "published"\nexcerpt: ${JSON.stringify(excerpt)}\n---\n\n${BODY}\n`,
  )
  zip.finish()

  const form = new FormData()
  form.set('file', new File(parts, 'export.zip', { type: 'application/zip' }))
  const res = await app.request('/api/import/archive', {
    method: 'POST', body: form, headers: { cookie, 'sec-fetch-site': 'same-origin' },
  })
  expect(res.status).toBe(200)
  return (await getPost('sharp'))!
}

describe('the excerpt an archive carries', () => {
  it('stays derived when an earlier release derived it', async () => {
    const back = await importPost('C is good, see issue 12 and snake case')
    expect(back.excerptAuto).toBe(true)
  })

  it('is kept when somebody typed it', async () => {
    const back = await importPost('Typed by hand.')
    expect(back.excerptAuto).toBeUndefined()
    expect(back.excerpt).toBe('Typed by hand.')
  })
})
