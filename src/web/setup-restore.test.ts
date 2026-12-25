// A backup loaded into an empty blog at first setup, driven through the real router (ADR 0067).
//
// Two blogs in one file: a source with an owner, posts, tags and pictures, archived the way the
// download archives it; then a fresh install the archive goes into. Most cases are refusals,
// because this is a door that creates an owner without a session, and the shut cases are the ones
// worth proving: no token, a blog that is not empty, an archive from another version, a sealed one
// with no key, and an archive that fails half-way and must leave the blog as empty as it found it.
import { afterAll, beforeEach, describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'
import { createUser, noUsersYet } from '@/auth/users'
import { createSession } from '@/auth/sessions'
import { savePost } from '@/content/posts'
import { getSettings, saveSettings } from '@/content/settings'
import { DEFAULT_BACKUPS } from '@/content/settings-defaults'
import { archiveStream } from '@/server/archive'
import { newIdentity, passphraseRecipient } from '@/server/backup-crypt'
import { tarEntries, tarStream, type TarEntry } from '@/server/tar'
import { resetLimits } from '@/server/rate-limit'
import { resetSetupToken, setupToken } from '@/server/setup-token'
import { holdingForClaim, loadBackupIntoEmptyBlog } from '@/server/load-backup'
import { adminT } from '@/i18n/admin-i18n'

const ROOT = join(process.cwd(), '.tmp/test-setup-restore')
const PASS = 'a passphrase somebody would actually type'
rmSync(ROOT, { recursive: true, force: true })
afterAll(() => {
  delete process.env.STORAGE_LOCAL_DIR
  dropDatabase(join(ROOT, 'last'))
  rmSync(ROOT, { recursive: true, force: true })
})

const bytesOf = async (s: ReadableStream<Uint8Array>): Promise<Uint8Array> => new Uint8Array(await new Response(s).arrayBuffer())

// ----- the source blog, archived twice: in the clear and sealed ----------------------------------

freshDatabase(join(ROOT, 'source'))
process.env.STORAGE_LOCAL_DIR = join(ROOT, 'source-uploads')
mkdirSync(join(ROOT, 'source-uploads', 'media'), { recursive: true })
writeFileSync(join(ROOT, 'source-uploads', 'media', 'photo.webp'), new Uint8Array(5000).map((_, i) => i & 0xff))
await createUser({ username: 'owner', email: 'owner@example.com', password: 'wandering violet cassette' })
// A device signed in to the old blog, and two MCP connections it had approved: what a restore must
// NOT bring back, and what it must say it did.
createSession((db().query('select id from users').get() as { id: number }).id)
for (const n of [1, 2]) {
  db().run(`insert into mcp_tokens (name, token_hash, prefix, created_at, expires_at) values (?, ?, 'vbmcp_x', 1, 9999999999999)`,
    [`Connector ${n}`, `hash-${n}`])
}
for (let i = 0; i < 12; i++) {
  await savePost({ title: `Ngày thứ ${i}`, slug: `day-${i}`, content: `Body ${i}`, status: 'published',
    date: '2020-01-01T00:00:00.000Z', tags: ['diary'] })
}
await saveSettings({ title: 'The moved blog', setupDone: true })
const SOURCE_POSTS = (db().query('select count(*) as n from posts').get() as { n: number }).n
const PLAIN = await bytesOf(await archiveStream())
const identity = newIdentity()
const pass = passphraseRecipient(PASS)
await saveSettings({ backups: { ...DEFAULT_BACKUPS, pubKey: identity.publicKey, passPub: pass.publicKey, passSalt: pass.salt } })
await saveSettings({ backups: { ...(await getSettings()).backups, encrypt: true } })
const SEALED = await bytesOf(await archiveStream())

/** The plain archive with its entries passed through `edit`, gzipped again. */
async function rewritten(edit: (name: string, bytes: Uint8Array) => Uint8Array): Promise<Uint8Array> {
  const out: TarEntry[] = []
  for await (const item of tarEntries((async function* () { yield new Uint8Array(gunzipSync(PLAIN)) })())) {
    const parts: Uint8Array[] = []
    for await (const piece of item.body()) parts.push(piece)
    const bytes = edit(item.name, new Uint8Array(Buffer.concat(parts)))
    out.push({ name: item.name, size: bytes.length, body: bytes })
  }
  return new Uint8Array(gzipSync(await bytesOf(tarStream(out))))
}

// ----- the empty blog ---------------------------------------------------------------------------

let n = 0
/** A brand-new install with nothing in it, as `docker compose up` leaves one. */
function freshInstall(): void {
  const dir = join(ROOT, `install-${++n}`)
  freshDatabase(dir)
  rmSync(join(ROOT, 'last'), { force: true, recursive: true })
  process.env.STORAGE_LOCAL_DIR = join(dir, 'uploads')
  resetSetupToken()
  resetLimits()
}

const app = createApp()
const load = (archive: Uint8Array, fields: Record<string, string> = {}) => {
  const form = new FormData()
  form.set('token', fields.token ?? setupToken())
  for (const [k, v] of Object.entries(fields)) if (k !== 'token') form.set(k, v)
  form.set('archive', new File([archive], 'quire-2026-10-03T120000.tar.gz'))
  return app.request('/setup/restore', { method: 'POST', body: form })
}
const count = (table: string): number => (db().query(`select count(*) as n from ${table}`).get() as { n: number }).n

beforeEach(freshInstall)

describe('a gzip bomb', () => {
  it('is refused before an upload larger than the store takes is read into memory', async () => {
    // 128 MiB of zeros in place of the picture: a few hundred kilobytes once gzipped, and twice the
    // default ceiling. It was gathered whole, and concatenated, before the store said no.
    const MiB = 1024 * 1024
    const bomb = await rewritten((name, bytes) => (name.endsWith('photo.webp') ? new Uint8Array(128 * MiB) : bytes))
    Bun.gc(true)
    const base = process.memoryUsage().rss
    let peak = base
    const timer = setInterval(() => { peak = Math.max(peak, process.memoryUsage().rss) }, 5)
    const res = await load(bomb)
    clearInterval(timer)
    expect(res.status).toBe(422)
    expect(noUsersYet()).toBe(true)
    expect(Math.round((Math.max(peak, process.memoryUsage().rss) - base) / MiB)).toBeLessThan(64)
  })
})

describe('the door', () => {
  it('is offered on the unclaimed screen and the claim screen, and closed once there is an owner', async () => {
    expect(await (await app.request('/setup')).text()).toContain('href="/setup/restore"')
    const claim = await (await app.request(`/setup?token=${setupToken()}`)).text()
    expect(claim).toContain(`/setup/restore?token=${setupToken()}`)
    const form = await (await app.request(`/setup/restore?token=${setupToken()}`)).text()
    expect(form).toContain('enctype="multipart/form-data"')
    // The token comes before the archive in the form, which is what lets the server check it first.
    expect(form.indexOf('name="token"')).toBeLessThan(form.indexOf('name="archive"'))
    await createUser({ username: 'someone', email: 's@example.com', password: 'wandering violet cassette' })
    expect((await app.request('/setup/restore')).status).toBe(404)
    expect((await load(PLAIN)).status).toBe(409)
  })

  it('refuses a wrong token before reading the archive, and loads nothing', async () => {
    const res = await load(PLAIN, { token: 'not-the-token' })
    expect(res.status).toBe(403)
    expect(count('posts')).toBe(0)
    expect(noUsersYet()).toBe(true)
  })
})

describe('a backup loaded into an empty blog', () => {
  it('brings every post, the owner, the settings and the pictures, and ends at the sign-in', async () => {
    const res = await load(PLAIN)
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('action="/login"')
    expect(count('posts')).toBe(SOURCE_POSTS)
    expect((db().query('select username from users').get() as { username: string }).username).toBe('owner')
    expect((await getSettings()).title).toBe('The moved blog')
    // Rebuilt by the triggers as the rows went in: search works on the moved blog.
    expect((db().query(`select count(*) as n from posts_fts where posts_fts match 'Ngày'`).get() as { n: number }).n).toBe(12)
    expect(readFileSync(join(process.env.STORAGE_LOCAL_DIR!, 'media', 'photo.webp')))
      .toEqual(readFileSync(join(ROOT, 'source-uploads', 'media', 'photo.webp')))
    // Claimed: the setup door is a claimed-blog page now, and the token is spent.
    expect((await app.request('/setup/restore')).status).toBe(404)
    expect((await load(PLAIN)).status).toBe(409)
  })

  it('opens a sealed one with its passphrase, and asks for a key without one', async () => {
    const without = await load(SEALED)
    expect(without.status).toBe(422)
    expect(count('posts')).toBe(0)
    const wrong = await load(SEALED, { passphrase: 'not it at all, sadly' })
    expect(wrong.status).toBe(422)
    const right = await load(SEALED, { passphrase: PASS })
    expect(right.status).toBe(200)
    expect(count('posts')).toBe(SOURCE_POSTS)
  }, 20_000)

  it('also opens it with the key from the key file', async () => {
    expect((await load(SEALED, { identity: identity.secret })).status).toBe(200)
    expect(noUsersYet()).toBe(false)
  })
})

describe('what a load leaves behind, and says', () => {
  it('signs nobody in: the old blog\'s sessions do not come with it', async () => {
    expect((await load(PLAIN)).status).toBe(200)
    expect(count('sessions')).toBe(0)
    expect(noUsersYet()).toBe(false)
  })

  it('says how many MCP tokens came with it, on the screen and in the activity log', async () => {
    const done = await (await load(PLAIN)).text()
    expect(count('mcp_tokens')).toBe(2)
    expect(done).toContain('2 MCP tokens came with it')
    expect(done).toContain('No sign-in came across with it')
    const logged = db().query(`select detail from activity_log where action = 'auth.owner.claimed'`).get() as { detail: string }
    expect(logged.detail).toContain('2 MCP token(s) loaded')
  })
})

describe('what it refuses', () => {
  it('a form of endless small fields, before the token is even looked at', async () => {
    const form = new FormData()
    for (let i = 0; i < 20; i++) form.set(`f${i}`, 'x')
    form.set('archive', new File([PLAIN], 'quire.tar.gz'))
    const res = await app.request('/setup/restore', { method: 'POST', body: form })
    expect(res.status).toBe(400)
    expect(noUsersYet()).toBe(true)
  })

  it('an archive whose schema does more than build tables, even where the schema is not used', async () => {
    const hostile = await rewritten((name, bytes) => name === 'content/schema.sql'
      ? new TextEncoder().encode(`attach database '${join(ROOT, 'planted.db')}' as x;\n${new TextDecoder().decode(bytes)}`)
      : bytes)
    const res = await load(hostile)
    expect(res.status).toBe(422)
    expect(count('posts')).toBe(0)
    expect(existsSync(join(ROOT, 'planted.db'))).toBe(false)
  })

  it('a blog somebody has already written in, even with no owner yet', async () => {
    db().run(`insert into posts (slug, title, content, status, date, updated_at, created_at) values ('mine', 'Mine', 'x', 'draft', 1, 1, 1)`)
    const res = await load(PLAIN)
    expect(res.status).toBe(409)
    expect(await res.text()).toContain('not empty')
    expect(count('posts')).toBe(1)
    expect(noUsersYet()).toBe(true)
  })

  it('an archive from another version, naming the version to upgrade the old blog to', async () => {
    const other = await rewritten((name, bytes) => name === 'manifest.json'
      ? new TextEncoder().encode(new TextDecoder().decode(bytes).replace(/"version": "[^"]+"/, '"version": "1.9.0"'))
      : bytes)
    const res = await load(other)
    expect(res.status).toBe(422)
    const body = await res.text()
    expect(body).toContain('1.9.0')
    expect(count('posts')).toBe(0)
  })

  it('an archive that fails half-way, leaving the blog exactly as empty as it was', async () => {
    // `users` comes after `posts` in the archive; damage it, and the posts already loaded must go.
    const damaged = await rewritten((name, bytes) => name === 'content/users.jsonl'
      ? new TextEncoder().encode(new TextDecoder().decode(bytes).replace('owner@example.com', 'other@example.com'))
      : bytes)
    const res = await load(damaged)
    expect(res.status).toBe(422)
    expect(count('posts')).toBe(0)
    expect(count('post_terms')).toBe(0)
    expect(noUsersYet()).toBe(true)
    expect(existsSync(join(process.env.STORAGE_LOCAL_DIR!, 'media', 'photo.webp'))).toBe(false)
    // And the door is still open: the right archive goes in afterwards.
    expect((await load(PLAIN)).status).toBe(200)
  })
})

describe('a claim and a load, never both', () => {
  it('a load refuses while a claim holds the blog, and a second claim is told to wait', async () => {
    const seen = await holdingForClaim(async () => {
      const second = await holdingForClaim(async () => 'second')
      const loaded = await loadBackupIntoEmptyBlog((async function* () { yield PLAIN })(), {}).then(() => 'loaded', (e: Error) => e.message)
      return { second, loaded }
    })
    expect(seen).toEqual({ second: null, loaded: 'busy' })
    expect(count('posts')).toBe(0)
    // Released: the load goes in now.
    expect((await load(PLAIN)).status).toBe(200)
  })
})

// ----- 2026-12-25: what a hostile archive, and a stranger before the claim, could still do --------

/** The plain archive with one table's lines passed through `edit`, and the manifest told the truth. */
async function retabled(entry: string, edit: (lines: string[]) => string[]): Promise<Uint8Array> {
  let rows = 0
  let sha256 = ''
  const [kind, file] = entry.split('/') as [string, string]
  const table = file.replace(/\.jsonl$/, '')
  // Two passes: the manifest comes first in the archive and has to state what the second pass writes.
  await rewritten((name, bytes) => {
    if (name !== entry) return bytes
    const lines = edit(new TextDecoder().decode(bytes).split('\n').filter((l) => l !== ''))
    const out = new TextEncoder().encode(lines.map((l) => `${l}\n`).join(''))
    rows = lines.length
    sha256 = new Bun.CryptoHasher('sha256').update(out).digest('hex')
    return out
  })
  return rewritten((name, bytes) => {
    if (name === entry) return new TextEncoder().encode(edit(new TextDecoder().decode(bytes).split('\n').filter((l) => l !== '')).map((l) => `${l}\n`).join(''))
    if (name !== 'manifest.json') return bytes
    const manifest = JSON.parse(new TextDecoder().decode(bytes)) as { databases: Record<string, { tables: { name: string; rows: number; sha256: string }[] }> }
    const t = manifest.databases[kind]!.tables.find((x) => x.name === table)!
    t.rows = rows
    t.sha256 = sha256
    return new TextEncoder().encode(JSON.stringify(manifest))
  })
}

/** One raw ustar entry appended to the plain archive: a name the writer here would never produce. */
function withEntry(name: string, body: string): Uint8Array {
  const tar = new Uint8Array(gunzipSync(PLAIN))
  const h = new Uint8Array(512)
  const put = (at: number, text: string): void => { h.set(new TextEncoder().encode(text), at) }
  put(0, name)
  put(100, '0000644\0')
  put(124, `${body.length.toString(8).padStart(11, '0')}\0`)
  put(156, '0')
  put(257, 'ustar\x0000')
  h.fill(0x20, 148, 156)
  put(148, `${h.reduce((n, b) => n + b, 0).toString(8).padStart(6, '0')}\0 `)
  const data = new Uint8Array(512)
  data.set(new TextEncoder().encode(body))
  return new Uint8Array(gzipSync(Buffer.concat([tar.subarray(0, tar.length - 1024), h, data, new Uint8Array(1024)])))
}

const usersColumn = (line: string, column: string, value: unknown): string => {
  const columns = (db().query('select name from pragma_table_info(?) order by cid').all('users') as { name: string }[]).map((c) => c.name)
  const row = JSON.parse(line) as unknown[]
  row[columns.indexOf(column)] = value
  return JSON.stringify(row)
}

describe('an archive with more in it than one owner\'s blog', () => {
  it('a second account is refused: nothing lists accounts, so nobody would ever see it', async () => {
    const two = await retabled('content/users.jsonl', (lines) => [
      lines[0]!, usersColumn(usersColumn(usersColumn(lines[0]!, 'id', 2), 'username', 'ghost'), 'email', 'ghost@example.com'),
    ])
    const res = await load(two)
    expect(res.status).toBe(422)
    // Its own sentence: a blog from before the one-account guard can hold two, and its owner's
    // real backup must not be told it is "not a backup, or damaged".
    const page = await res.text()
    expect(page).toContain(adminT('en').setupRestoreTwoAccounts)
    expect(page).not.toContain(adminT('en').setupRestoreBad)
    expect(noUsersYet()).toBe(true)
    expect(count('posts')).toBe(0)
    expect(existsSync(join(process.env.STORAGE_LOCAL_DIR!, 'media', 'photo.webp'))).toBe(false)
  })
})

describe('a manifest that repeats itself', () => {
  it('is refused before the live schema is asked about each entry', async () => {
    const repeated = await rewritten((name, bytes) => {
      if (name !== 'manifest.json') return bytes
      const manifest = JSON.parse(new TextDecoder().decode(bytes)) as { databases: { content: { tables: { name: string }[] } } }
      const users = manifest.databases.content.tables.find((t) => t.name === 'users')!
      for (let i = 0; i < 2000; i++) manifest.databases.content.tables.push(users)
      return new TextEncoder().encode(JSON.stringify(manifest))
    })
    const res = await load(repeated)
    expect(res.status).toBe(422)
    expect(noUsersYet()).toBe(true)
    expect(count('posts')).toBe(0)
  })
})

describe('a stranger before the claim', () => {
  it('cannot shut the door with a notebook code or a webmention: both are a visit to an empty blog', async () => {
    expect((await app.request('/api/pen/code', { method: 'POST' })).status).toBe(201)
    const mention = await app.request('/webmention', {
      method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'source=http://elsewhere.example/x&target=http://localhost:3000/x',
    })
    expect(mention.status).toBe(202)
    expect(count('reader_keys') + count('webmentions')).toBe(2)
    expect((await load(PLAIN)).status).toBe(200)
    // The archive's own rows took their place: the source had neither.
    expect(count('reader_keys') + count('webmentions')).toBe(0)
    expect(count('posts')).toBe(SOURCE_POSTS)
  })
})

describe('an archive that is wrong is said to be wrong, not the server', () => {
  it('a row the schema refuses, a line that is not a row, and a name the store cannot hold: 422 each, and the blog empty', async () => {
    const cases: Uint8Array[] = [
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'password_hash', null)]),
      await retabled('content/users.jsonl', () => ['{{{']),
      await retabled('content/users.jsonl', (lines) => [JSON.stringify((JSON.parse(lines[0]!) as unknown[]).slice(1))]),
      // What SQLite itself says of a value: `datatype mismatch` for text in an integer key, and
      // the store's own refusal of a value that is no column value (an object, an array).
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'id', 'abc')]),
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'username', { a: 1 })]),
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'username', [1, 2])]),
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'id', { $b64: 'AAEC' })]),
      await retabled('content/users.jsonl', (lines) => [JSON.stringify([...(JSON.parse(lines[0]!) as unknown[]), 1, 2])]),
      await retabled('content/users.jsonl', (lines) => [usersColumn(lines[0]!, 'id', 1e300)]),
      await retabled('content/users.jsonl', () => ['7']),
      withEntry('uploads/private/kept-apart', 'x'),
      withEntry('uploads/media/photo.webp/inside', 'x'),
    ]
    for (const [at, archive] of cases.entries()) {
      freshInstall()
      const res = await load(archive)
      const page = await res.text()
      expect(`case ${at}: ${res.status}`).toBe(`case ${at}: 422`)
      // The server's own paths are nobody's business on a screen a setup code opens.
      expect(page).not.toContain(process.env.STORAGE_LOCAL_DIR!)
      expect(noUsersYet()).toBe(true)
      expect(count('posts')).toBe(0)
      expect(existsSync(join(process.env.STORAGE_LOCAL_DIR!, 'media', 'photo.webp'))).toBe(false)
    }
  })
})
