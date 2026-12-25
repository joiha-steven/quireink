// An archive answered from the page cache never asks for the list of every public post.
//
// The moved-slug lookup exists for a 404. Both routes used to build the list of names first and
// pass it in, so a cached /tag/x or /series/x still walked every post on every hit (2026-12-25).
import { describe, it, expect, afterAll, beforeEach, spyOn } from 'bun:test'
import { freshDatabase, dropDatabase } from '@/test/db'
import { db } from '@/test/sqlite'
import { createApp } from '@/web/app'
import * as posts from '@/content/posts'
import { clearCache } from '@/server/cache'

const DIR = './.tmp/test-term-moved'
freshDatabase(DIR)
const reads = spyOn(posts, 'getPublicPosts')
afterAll(() => { reads.mockRestore(); dropDatabase(DIR) })

const app = createApp()
beforeEach(() => {
  for (const t of ['posts', 'post_terms', 'settings']) db().run(`delete from ${t}`)
  clearCache()
})

describe('a cached term archive', () => {
  for (const path of ['/tag/ink', '/series/letters']) {
    it(`${path} reads the post list to draw the page, and not to serve it again`, async () => {
      await posts.savePost({
        title: 'One', slug: 'one', status: 'published', content: 'Body.', excerpt: 'Set.',
        date: '2026-01-01T00:00:00.000Z', tags: ['Ink'], series: 'Letters',
      })
      expect((await app.request(path)).status).toBe(200)
      expect(reads.mock.calls.length).toBeGreaterThan(0)
      reads.mockClear()
      expect((await app.request(path)).status).toBe(200)
      expect(reads.mock.calls.length).toBe(0)
    })
  }

  it('still reads it for an address that is not there', async () => {
    reads.mockClear()
    expect((await app.request('/tag/nowhere')).status).toBe(404)
    expect(reads.mock.calls.length).toBeGreaterThan(0)
  })
})
