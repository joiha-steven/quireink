// What a stranger's server says about itself goes into this blog's log, so it is written the way
// a request path is: a line break in an actor's `id` or `inbox` was a second log line of the
// stranger's choosing (2026-12-25).
import { afterAll, beforeAll, describe, expect, it, spyOn } from 'bun:test'
import { generateKeyPairSync } from 'node:crypto'
import { dropDatabase, freshDatabase } from '@/test/db'
import { createApp } from '@/web/app'
import { saveSettings } from '@/content/settings'
import { ensureKeys } from '@/ap/keys'
import { signRequest } from '@/ap/signature'
import { forgetRemoteActors, setApFetcher } from '@/ap/deliver'
import { enqueue } from '@/ap/store'
import { apTick } from '@/ap/tick'

const DIR = './.tmp/test-ap-log'
freshDatabase(DIR)
const app = createApp()
const SITE = 'https://blog.example'
const FORGED = '\n[ERROR] GET / 500 1ms'
const WHO = 'https://elsewhere.test/users/someone'

const them = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
})

beforeAll(async () => {
  await saveSettings({ siteUrl: SITE, title: 'A Blog', activitypub: { enabled: true, handle: 'quire' } })
  ensureKeys()
})
afterAll(() => { setApFetcher(null); dropDatabase(DIR) })

/** Every line written to the error stream while `work` runs. */
async function errorLines(work: () => Promise<unknown>): Promise<string[]> {
  const errors = spyOn(console, 'error').mockImplementation(() => undefined)
  try {
    await work()
    return errors.mock.calls.flatMap((call) => String(call[0]).split('\n'))
  } finally {
    errors.mockRestore()
  }
}

describe('a remote server cannot write a log line of its own', () => {
  it('through the id in its actor document, when its signature is refused', async () => {
    forgetRemoteActors()
    setApFetcher(async () => new Response(JSON.stringify({
      id: `${WHO}${FORGED}`,
      inbox: `${WHO}/inbox`,
      publicKey: { id: `${WHO}#main-key`, publicKeyPem: them.publicKey },
    })))
    const body = JSON.stringify({ type: 'Follow', actor: WHO, object: `${SITE}/ap/actor` })
    const signed = signRequest({ method: 'POST', url: `${SITE}/ap/inbox`, body, keyId: `${WHO}#main-key`, privateKeyPem: them.privateKey })
    const lines = await errorLines(async () => {
      const res = await app.request('/ap/inbox', { method: 'POST', body: body.replace('Follow', 'Undo'), headers: signed.headers })
      expect(res.status).toBe(401)
    })
    expect(lines).toHaveLength(1)
    expect(lines[0]).toStartWith(`[ERROR] ap.inbox ${WHO}%0A[ERROR] GET / 500 1ms: `)
  })

  it('through the inbox a delivery is dropped at', async () => {
    enqueue('{"type":"Accept"}', [`${WHO}/inbox${FORGED}`])
    setApFetcher(async () => new Response(null, { status: 410 }))
    const lines = await errorLines(() => apTick())
    expect(lines).toEqual([`[ERROR] ap.deliver ${WHO}/inbox%0A[ERROR] GET / 500 1ms: refused 410, dropped`])
  })
})
