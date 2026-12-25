// WHAT IS TYPED AS TEXT COMES BACK AS TEXT.
//
// `round-trip.test.ts` starts from Markdown, so it only ever sees shapes a parser produced. The
// editor hands the writer something a parser never does: characters typed as PROSE that happen
// to spell notation. Each case here was typed into the real editor and saved on 2026-12-25, and
// each published a formula or a pen stroke in place of the writer's words.
//
// The escaper works on one text node. The parser reads the paragraph. Every failure below is
// assembled from pieces no single node holds, which is why `to-markdown.ts` reads a run back
// before it trusts it — and why the last test here types at random instead of naming shapes.

import { describe, expect, it } from 'bun:test'
import type { Block, Document, Inline } from './ast'
import { inlineChildren } from './ast'
import { parse, toHtml } from './index'
import { toMarkdown } from './to-markdown'

const text = (value: string): Inline => ({ type: 'text', value })
const BREAK: Inline = { type: 'hardbreak' }
const doc = (...children: Inline[]): Document => ({ type: 'document', children: [{ type: 'paragraph', children }] })

/** The words of a run, and whether any of it came back as a formula or a stroke. */
function read(nodes: readonly Inline[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.type === 'text') out += node.value
    else if (node.type === 'hardbreak' || node.type === 'softbreak') out += '\n'
    else if (node.type === 'code') out += `\`${node.value}\``
    else if (node.type === 'link') out += `<${read(node.children)}|${node.url}>`
    else out += `{${node.type}:${read(inlineChildren(node))}}`
  }
  return out
}

const reopened = (saved: string): string =>
  parse(saved).children.map((b: Block) => (b.type === 'paragraph' ? read(b.children) : `{${b.type}}`)).join('\n\n')

/** Type these lines into one paragraph, save, open again: the words that come back. */
function typed(...lines: string[]): string {
  const children: Inline[] = []
  lines.forEach((line, i) => {
    if (i > 0) children.push(BREAK)
    children.push(text(line))
  })
  return reopened(toMarkdown(doc(...children)))
}

describe('prose that spells a formula', () => {
  it('keeps a bracket and a backslash the writer typed in one sentence', () => {
    // `\[` for the bracket, `\\` for the backslash, and the two meet a `]`: display maths.
    expect(typed('A class like [a-z\\] is odd')).toBe('A class like [a-z\\] is odd')
    expect(typed('[x] and \\]')).toBe('[x] and \\]')
  })

  it('keeps a bracket in a sentence that ends on a code span holding the closer', () => {
    const saved = toMarkdown(doc(text('See [1] and use '), { type: 'code', value: 'a\\]' }))
    expect(reopened(saved)).toBe('See [1] and use `a\\]`')
  })

  it('keeps a link whose label holds a lone bracket, after a bracket in the prose', () => {
    const saved = toMarkdown(doc(text('[x] and '), { type: 'link', url: 'https://e.com', children: [text('a ] b')] }))
    expect(reopened(saved)).toBe('[x] and <a ] b|https://e.com>')
  })

  it('keeps a row of dollar signs that means a price band', () => {
    expect(typed('$$$$ is dear, $$ is fair')).toBe('$$$$ is dear, $$ is fair')
    expect(typed('$$$$x$$x')).toBe('$$$$x$$x')
  })

  it('still writes a real formula in the delimiters it came in', () => {
    for (const source of ['Then \\[E=mc^2\\] holds, see [1].\n', 'Costs $5, and $x^2$ is maths.\n', 'So \\(a\\) and [b].\n']) {
      expect(toHtml(toMarkdown(parse(source)))).toBe(toHtml(source))
    }
  })
})

describe('prose that spells a pen stroke', () => {
  it('keeps two highlights typed back to back as characters', () => {
    expect(typed('==x====x==')).toBe('==x====x==')
    expect(typed('=====x==x')).toBe('=====x==x')
  })

  it('does not draw an underline from one line to the next', () => {
    expect(typed('a ++b', 'c++ d')).toBe('a ++b\nc++ d')
  })

  it('does not strike from one line to the next', () => {
    expect(typed('a ~~b', 'c~~ d')).toBe('a ~~b\nc~~ d')
  })

  it('keeps a line of dollar signs in the paragraph it was typed in', () => {
    expect(typed('x', '$$$$')).toBe('x\n$$$$')
  })

  it('leaves a bracket reference the writer typed as they typed it', () => {
    expect(typed('a &#91;^1] b')).toBe('a &#91;^1] b')
    expect(typed('$$$$ &#91;!NOTE] $$')).toBe('$$$$ &#91;!NOTE] $$')
  })

  it('keeps a private-use character the writer pasted, in either spelling', () => {
    // U+E05B stood in for a bracket while a run was written the second way, and was turned
    // into `&#91;` on every run: an icon-font glyph pasted into a post published as `[`.
    expect(typed('icon \uE05B here')).toBe('icon \uE05B here')
    expect(typed('$$$$ \uE05B [x] $$')).toBe('$$$$ \uE05B [x] $$')
    expect(typed('$$$$ \uE05B^1] \uE05C $$')).toBe('$$$$ \uE05B^1] \uE05C $$')
  })

  it('keeps a stroke over words that hold its own mark', () => {
    for (const [type, word] of [['underline', 'wC++w'], ['ink', 'a==b'], ['ring', 'x@@y']] as const) {
      const saved = toMarkdown(doc(text('see '), { type, raw: '', children: [text(word)] }, text(' now')))
      expect(reopened(saved)).toBe(`see {${type}:${word}} now`)
    }
  })

  it('keeps a stroke over words that begin or end with its own mark', () => {
    const MARK = { underline: '+', ink: '=', ring: '@' } as const
    for (const type of ['underline', 'ink', 'ring'] as const) {
      const m = MARK[type]
      for (const word of [`C${m}${m}`, `a${m}`, `${m}b`, `${m}${m}b`, `${m}ba${m}a`, `${m}`, `${m}${m}${m}`, `a ${m}${m} b${m}`]) {
        const saved = toMarkdown(doc(text('see '), { type, raw: '', children: [text(word)] }, text(' now')))
        expect(reopened(saved)).toBe(`see {${type}:${word}} now`)
        expect(toMarkdown(parse(saved))).toBe(saved)
      }
    }
  })

  it('and writes an ordinary stroke with no entity in it', () => {
    expect(toMarkdown(doc(text('see '), { type: 'underline', raw: '', children: [text('C + code = x')] }))).toBe('see ++C + code = x++\n')
  })

  it('and the counter-test: prose that pairs with nothing keeps no backslash', () => {
    expect(toMarkdown(doc(text('x == y and C++ costs $5, see [1]')))).toBe('x == y and C++ costs $5, see \\[1]\n')
    expect(toMarkdown(doc(text('i++ then'), BREAK, text('j++ too')))).toBe('i++ then\\\nj++ too\n')
  })
})

describe('a backslash in a table cell', () => {
  const code = (value: string): Inline => ({ type: 'code', value })
  const flat = (nodes: readonly Inline[]): string =>
    nodes.map((n) => (n.type === 'text' ? n.value : n.type === 'code' ? `\`${n.value}\`` : `{${n.type}}`)).join('')

  it('comes back as typed, beside a bracket, a pipe, or the end of the cell', () => {
    const cells: Inline[][] = [[text('a\\]b')], [text('\\\\[')], [text('tail\\')], [text('a\\|b')], [text('a|b')], [text('a\\\\|b')],
      [code('a\\|b')], [code('a|b')], [code('a\\')], [text('x\\'), code('|')]]
    for (const children of cells) {
      const table: Block = { type: 'table', align: [null, null], head: [{ children: [text('h')] }, { children: [text('k')] }], rows: [[{ children }, { children: [text('z')] }]] }
      const saved = toMarkdown({ type: 'document', children: [table] })
      const back = parse(saved).children[0]
      if (back?.type !== 'table') throw new Error(`not a table: ${saved}`)
      expect(back.rows[0]!.length).toBe(2)
      expect(flat(back.rows[0]![0]!.children)).toBe(flat(children))
      expect(toMarkdown(parse(saved))).toBe(saved)
    }
  })
})

describe('anything at all, typed as text', () => {
  // The pieces a writer can put next to each other without meaning notation by any of them.
  const PIECES = ['#', '# x', '>', '- x', '---', '===', '+ x', '* x', '***', '1. x', '1)', '~~~', '```', '`', '|', '--- | ---',
    '[', ']', '[x]', '[^1]', '[!NOTE]', '[a][b]', '[a](b)', '![a](b)', '<div>', '&amp;', '&', '$', '$x$', '$$', '$$x$$', '\\',
    '\\[', '\\]', '\\(x\\)', '\\[x\\]', '==x==', '++x++', '@@x@@', '~x~', '~~x~~', 'word', 'two words', ' ', '(', ')', '^', '_', '*']

  it('comes back as the same characters, 4,000 paragraphs out of 4,000', () => {
    // mulberry32: stays inside 32 bits, so the sequence does not fold back on itself.
    let seed = 20261225
    const next = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return (((t ^ (t >>> 14)) >>> 0) % n)
    }
    const lost: string[] = []
    for (let round = 0; round < 4000; round++) {
      const lines: string[] = []
      for (let l = 0, count = 1 + next(3); l < count; l++) {
        let line = ''
        for (let k = 0, pieces = 1 + next(3); k < pieces; k++) line += PIECES[next(PIECES.length)]
        // A line's own edge whitespace is not kept by Markdown, and is not what this is about.
        lines.push(line.trim() || 'x')
      }
      const back = typed(...lines)
      if (back !== lines.join('\n')) lost.push(`${JSON.stringify(lines)} came back ${JSON.stringify(back)}`)
    }
    expect(lost.slice(0, 8)).toEqual([])
  })
})
