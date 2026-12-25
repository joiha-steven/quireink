// A share card of one letter is drawn, and drawn in bounded time.
//
// Reproduced 2026-12-25 against a running instance: `GET /og?title=a&site=a` never answered, and
// neither did any request after it, health included, until the process was restarted. satori
// 0.29.1 loops forever when a word under the pen is ONE grapheme with `word-break: break-all` in a
// box that shrinks to its content: the pull-back margin leaves the box narrower than the glyph, and
// the line breaker looks for a place to break a word that has none. No login was needed, and a blog
// whose name is one letter hung on its own cards.
//
// The loop is synchronous, so the cards are drawn in a child process (`src/test/og-card-run.ts`)
// and this test is the clock: a card that prints no line for LIMIT_MS is the fault.

import { describe, expect, it } from 'bun:test'
import { resolve } from 'node:path'
import type { OgCard } from '@/render/og-card'

const LIMIT_MS = 20_000
const RUNNER = resolve(import.meta.dir, '../test/og-card-run.ts')

const ONE = { letter: 'a', digit: '7', Vietnamese: 'ế', Cyrillic: 'я', CJK: '字', emoji: '😀', empty: '' }
const FIELDS = ['title', 'site', 'date', 'desc'] as const

const cards: Array<{ name: string; card: OgCard }> = []
for (const field of FIELDS) {
  for (const [kind, value] of Object.entries(ONE)) {
    cards.push({ name: `${field} = ${kind}`, card: { title: 'A title', site: 'My Blog', [field]: value } })
    // The same value with nothing else in the foot: the date leads it, or the site name does.
    if (field === 'site' || field === 'date') cards.push({ name: `${field} = ${kind}, alone in the foot`, card: { title: 'A title', [field]: value } })
  }
}
// Every line one grapheme at once, and the two requests that were reproduced.
for (const [kind, value] of Object.entries(ONE)) {
  cards.push({ name: `every line = ${kind}`, card: { title: value, desc: value, site: value, date: value } })
}
cards.push({ name: '/og?title=a&site=a', card: { title: 'a', site: 'a' } })
cards.push({ name: '/og?title=a&date=7', card: { title: 'a', date: '7' } })

/** Draws every card in one child; the name of the first that goes quiet for LIMIT_MS, or null. */
async function firstStuck(): Promise<{ stuck: string | null; drawn: number; exit: number | null; stderr: string }> {
  const child = Bun.spawn(['bun', RUNNER, JSON.stringify(cards.map((c) => c.card))], { stdout: 'pipe', stderr: 'pipe' })
  let current = -1
  let drawn = 0
  let stuck: string | null = null
  let clock = setTimeout(() => undefined, 0)
  const arm = (): void => {
    clearTimeout(clock)
    clock = setTimeout(() => {
      stuck = cards[current]?.name ?? 'before the first card'
      child.kill(9)
    }, LIMIT_MS)
  }
  arm()
  const decoder = new TextDecoder()
  let pending = ''
  for await (const chunk of child.stdout) {
    pending += decoder.decode(chunk, { stream: true })
    const lines = pending.split('\n')
    pending = lines.pop() ?? ''
    for (const line of lines) {
      const [word, index] = line.split(' ')
      if (word === 'start') current = Number(index)
      if (word === 'done') drawn += 1
      arm()
    }
  }
  const exit = await child.exited
  clearTimeout(clock)
  return { stuck, drawn, exit: stuck ? null : exit, stderr: (await new Response(child.stderr).text()).slice(0, 400) }
}

describe('a share card with a line of one grapheme', () => {
  it(`draws all ${cards.length} cards, none taking ${LIMIT_MS / 1000} s`, async () => {
    const result = await firstStuck()
    expect(result).toEqual({ stuck: null, drawn: cards.length, exit: 0, stderr: '' })
  }, 240_000)
})
