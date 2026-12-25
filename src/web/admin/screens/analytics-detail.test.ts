// One page's analytics, asked for by a path that is also a name every object inherits.
//
// Reproduced 2026-12-25: `GET /admin/analytics?path=__proto__` answered 500, and so did
// `constructor`, because the title was read off a plain object by the request's own string and
// what came back was not a string. The page has no views, so the answer is the empty detail.

import { describe, expect, it, afterAll, beforeAll, spyOn } from 'bun:test'
import { freshDatabase, dropDatabase } from '@/test/db'
import { createUser } from '@/auth/users'
import { COOKIE_NAME, createSession } from '@/auth/sessions'
import { createApp } from '@/web/app'

const DIR = './.tmp/test-analytics-detail'
freshDatabase(DIR)
afterAll(() => dropDatabase(DIR))

const app = createApp()
let cookie = ''
beforeAll(async () => {
  const user = await createUser({ username: 'owner', email: 'o@example.com', password: 'wandering violet cassette' })
  cookie = `${COOKIE_NAME}=${createSession(user.id).token}`
})

describe('the analytics detail of a path named like an inherited property', () => {
  for (const path of ['__proto__', 'constructor', 'toString', 'hasOwnProperty']) {
    it(`${path}: the screen and its view both answer, with the path as the title`, async () => {
      const errors = spyOn(console, 'error').mockImplementation(() => undefined)
      const lines = spyOn(console, 'log').mockImplementation(() => undefined)
      try {
        const page = await app.request(`/admin/analytics?path=${path}`, { headers: { cookie } })
        expect(page.status).toBe(200)
        expect(await page.text()).toContain(`>${path}</span>`)
        expect(errors).not.toHaveBeenCalled()
      } finally {
        errors.mockRestore()
        lines.mockRestore()
      }
    })
  }
})
