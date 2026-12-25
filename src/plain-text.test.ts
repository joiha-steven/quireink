import { describe, it, expect } from '@/test/vitest'
import { isDerivedExcerpt } from '@/content/posts'
import { formerPlainText, toPlainText } from './plain-text'

describe('toPlainText, where it read the source and the page disagreed', () => {
  // Each was in the excerpt, the meta description, the OG card and the RSS summary (2026-12-25).
  it('reads a backslash at the end of a line as the line break it is', () => {
    expect(toPlainText('line one\\\nline two')).toBe('line one line two')
  })

  it('reads a numeric character reference as its character, as the serializer writes them', () => {
    expect(toPlainText('first line\\\n&#32;   a poem line')).toBe('first line a poem line')
    expect(toPlainText('A class like &#91;a-z\\\\] is odd')).toBe('A class like [a-z\\] is odd')
    expect(toPlainText('a &#35; b &#x2a; c')).toBe('a # b * c')
  })

  it('keeps a hash and an angle bracket that are not at the head of a line', () => {
    expect(toPlainText('C# and F#, issue #12, a -> b')).toBe('C# and F#, issue #12, a -> b')
    expect(toPlainText('## Title ##\n\n> quoted\n> > twice')).toBe('Title quoted twice')
  })

  it('still drops a quote or a heading marker inside a list item, however deep', () => {
    expect(toPlainText('10. Mười\n\n    > trích dẫn\n\nHết')).toBe('Mười trích dẫn Hết')
    expect(toPlainText('- a\n  - b\n\n    > sâu')).toBe('a b sâu')
    expect(toPlainText('- a\n\n    # Head in item')).toBe('a Head in item')
    expect(toPlainText('> - > x')).toBe('- x')
  })

  it('and inside a quote, where the editor writes two spaces and more between markers', () => {
    expect(toPlainText('> - b\n>\n>   > c')).toBe('- b c')
    expect(toPlainText('> - b\n>\n>   > > c')).toBe('- b c')
    expect(toPlainText('> 10. b\n>\n>     ## Head')).toBe('10. b Head')
    expect(toPlainText('>  ## Title\n>\n>  words')).toBe('Title words')
    expect(toPlainText('>  > x')).toBe('x')
  })

  it('reads a line of thousands of markers in time that grows with its length', () => {
    const started = performance.now()
    for (const head of ['> ', '>', '>  ', '- > ', '1. >   - ', '-  ']) {
      toPlainText(`${head.repeat(8000)}x #`)
      toPlainText(`${head.repeat(8000)}# x #`)
      toPlainText(`${head.repeat(30)}x #`)
    }
    expect(performance.now() - started).toBeLessThan(250)
  })

  it('keeps an underscore inside a word', () => {
    expect(toPlainText('snake_case_name and _emphasis_ and __init__')).toBe('snake_case_name and emphasis and init')
  })

  it('leaves a setext underline out', () => {
    expect(toPlainText('Setext One\n==========\n\nFirst words')).toBe('Setext One First words')
  })

  it('says the same thing before and after a save', () => {
    // Left: as typed. Right: what the editor writes for it.
    for (const [typed, saved] of [
      ['Some <b>bold</b> text', 'Some \\<b>bold\\</b> text'],
      ['see <https://example.com/path> now', 'see https://example.com/path now'],
      ['snake_case stays', 'snake\\_case stays'],
    ] as const) expect(toPlainText(saved)).toBe(toPlainText(typed))
    expect(toPlainText('\\[tab](not a link)')).toBe('[tab](not a link)')
  })

  it('reads a hostile line in time that grows with its length', () => {
    // Each was quadratic in a draft of this file: a heading with a long run of spaces before
    // its last word, and an unclosed angle bracket in front of a long run of `a@`.
    const started = performance.now()
    toPlainText(`# a${' '.repeat(60_000)}x`)
    toPlainText(`<${'a@'.repeat(30_000)}`)
    toPlainText(`# ${'#'.repeat(60_000)}`)
    expect(performance.now() - started).toBeLessThan(250)
  })
})

describe('the reading kept for recognising an excerpt stored before 2026-12-25', () => {
  const body = 'C# is good, see issue #12 and snake_case'

  it('still gives the words that release stored', () => {
    expect(formerPlainText(body)).toBe('C is good, see issue 12 and snake case')
    expect(toPlainText(body)).toBe(body)
  })

  it('so an excerpt derived then is still known as derived, and one typed by hand is not', () => {
    expect(isDerivedExcerpt('C is good, see issue 12 and snake case', body, 50)).toBe(true)
    expect(isDerivedExcerpt(body, body, 50)).toBe(true)
    expect(isDerivedExcerpt('C# is great', body, 50)).toBe(false)
  })
})
