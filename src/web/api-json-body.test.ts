// A JSON body that parses to something other than an object is a 400, on every route that reads one.
//
// Reproduced 2026-12-25 against a running instance: `POST /api/auth/login` with the body `null`
// answered 500, and so did eleven more public routes, because `.catch(() => ({}))` covers a body
// that is not JSON and `null` is JSON. The routes are read off the router rather than listed, so a
// new one is held to the same answer.

import { describe, expect, it, afterAll, beforeAll, spyOn } from 'bun:test'
import { freshDatabase, dropDatabase } from '@/test/db'
import { createUser } from '@/auth/users'
import { COOKIE_NAME, createSession } from '@/auth/sessions'
import { resetLimits } from '@/server/rate-limit'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-api-json-body'
freshDatabase(DIR)
afterAll(() => dropDatabase(DIR))

const app = createApp()
let cookie = ''
beforeAll(async () => {
  const user = await createUser({ username: 'owner', email: 'o@example.com', password: 'wandering violet cassette' })
  cookie = `${COOKIE_NAME}=${createSession(user.id).token}`
})

const WRITES = new Set(['POST', 'PUT', 'PATCH', 'DELETE'])
const routes = [...new Set(
  app.routes
    .filter((r) => WRITES.has(r.method) && !r.path.includes('*'))
    // Signing out mid-run would turn every later request into a 401 and prove nothing.
    .filter((r) => !/logout|signout|revoke-others|\/sessions\//.test(r.path))
    .map((r) => `${r.method} ${r.path.replace(/:\w+/g, 'x')}`),
)].sort()

describe('a JSON body that is not an object', () => {
  it('finds the write routes', () => {
    expect(routes.length).toBeGreaterThan(80)
    expect(routes).toContain('POST /api/auth/login')
  })

  for (const body of ['null', '[]', '"text"', '7', 'true', '{', '']) {
    it(`${JSON.stringify(body)}: no route answers 5xx`, async () => {
      const errors = spyOn(console, 'error').mockImplementation(() => undefined)
      const lines = spyOn(console, 'log').mockImplementation(() => undefined)
      const broken: string[] = []
      try {
        for (const route of routes) {
          resetLimits()
          const [method, path] = route.split(' ') as [string, string]
          for (const signedIn of [false, true]) {
            const res = await app.request(path, {
              method,
              body,
              headers: {
                'content-type': 'application/json',
                'sec-fetch-site': 'same-origin',
                origin: 'http://localhost',
                ...(signedIn ? { cookie } : {}),
              },
            })
            if (res.status >= 500) broken.push(`${route} ${signedIn ? 'as owner' : 'as a stranger'} -> ${res.status}`)
            // A refusal in JSON is the typed one, `{ error: string }`, whichever route wrote it.
            if (res.status >= 400 && (res.headers.get('content-type') ?? '').includes('json')) {
              const refusal: unknown = await res.json().catch(() => null)
              const typed = refusal !== null && typeof refusal === 'object' && 'error' in refusal && typeof refusal.error === 'string'
              if (!typed) broken.push(`${route} -> ${res.status} without { error }`)
            }
          }
        }
      } finally {
        errors.mockRestore()
        lines.mockRestore()
      }
      expect(broken).toEqual([])
    })
  }
})
