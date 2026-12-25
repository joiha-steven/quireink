// Markdown -> the words alone: the excerpt, the meta description, the OG card, the RSS summary
// and the word count. Split out of `utils.ts` at the 400-line ceiling on 2026-12-25; that file
// re-exports `toPlainText`, so every caller keeps the import it had.
//
// Regular expressions over the SOURCE, where ADR 0052 means a walk of the tree. Each rule below
// is a place the two were found to disagree, with what the reader saw.

import { INK_SYNTAX_GLOBAL, RING_SYNTAX_GLOBAL, UNDER_SYNTAX_GLOBAL } from '@/pen/grammar'
// `math-syntax`, NOT `math`: the grammar, not the renderer. Fifteen admin files import this
// module, and `render/math.ts` imports Temml: three regexes cost every admin screen 212 KB of
// LaTeX engine until this line pointed one file to the left (`math-syntax.ts`).
import { MATH_SYNTAX_GLOBAL, mathOf, isDisplayMatch } from '@/md/math-syntax'

/** TeX source -> the letters and numbers in it: control words, braces, `&` and `\\` go. */
const stripTex = (tex: string) =>
  tex.replace(/\\[a-zA-Z]+|\\\\|[{}&]/g, ' ').replace(/\s+/g, ' ').trim()

/** `[label]: destination "title"` on a line of its own, up to three spaces in. Not a footnote. */
const LINK_DEFINITION = /^[ \t]{0,3}\[([^\]^\n][^\]\n]*)\]:[ \t]*\S+.*$/gm

const WORD_CHAR = /[\p{L}\p{N}]/u
// ONE marker with the space in front of it, as a group of its own: repeated, each turn must
// take a marker, so there is one way to read a line however many it holds. Written with the
// space on BOTH sides of the marker it was ambiguous, and `> ` twenty-four times in front of
// a word took 435 ms where sixteen took 1.5.
const MARKER = String.raw`(?:[ \t]*(?:(?:[-+*]|\d{1,9}[.)])(?=[ \t])|>))`
const LINE_HEAD = new RegExp(`^${MARKER}+`, 'gm')
const HEADING_AT_HEAD = new RegExp(String.raw`^(${MARKER}*[ \t]*)#{1,6}(?=[ \t]|$)(.*)$`, 'gm')

/** A heading's text without its closing run of `#`, which needs a space in front to be one. */
function withoutClosingHashes(rest: string): string {
  const text = rest.trimEnd()
  let end = text.length
  while (end > 0 && text[end - 1] === '#') end--
  if (end === text.length) return rest
  return end === 0 || text[end - 1] === ' ' || text[end - 1] === '\t' ? text.slice(0, end) : rest
}

export const toPlainText = (markdown: string): string => plain(markdown, false)

/**
 * `toPlainText` as it read until 2026-12-25, kept for ONE caller: recognising a stored excerpt
 * as one this function derived, so it goes on following the body instead of being frozen as
 * the author's own words. Every rule that changed that day asks `old` which answer to give,
 * and a rule that reading did not have hands its match back untouched.
 */
export const formerPlainText = (markdown: string): string => plain(markdown, true)

// Strip markdown/HTML to plain text.
function plain(markdown: string, old: boolean): string {
  // REFERENCE LINKS, which the rules below never knew: `[the docs][d]` and its definition
  // `[d]: https://…` went into the excerpt, the meta description, the OG card and the RSS
  // summary as typed (found 2026-09-19). The labels are gathered first, so a shortcut `[word]`
  // is taken for a link only when the piece defines it — otherwise it is brackets in prose.
  const defined = new Set<string>()
  for (const m of markdown.matchAll(LINK_DEFINITION)) defined.add(m[1]!.trim().toLowerCase())
  return markdown
    .replace(LINK_DEFINITION, ' ')
    // `!` in front makes it a PICTURE by reference, which leaves nothing in the words, the
    // same as an inline one; it printed "!logo" into the summary (release review, 2026-09-23).
    .replace(/(!?)\[([^\][\n]+)\]\[([^\][\n]*)\]/g, (all, bang: string, text: string, label: string) =>
      defined.has((label || text).trim().toLowerCase()) ? (bang ? ' ' : text) : all)
    .replace(/\[([^\][\n]+)\](?![[(:])/g, (all, text: string) => (defined.has(text.trim().toLowerCase()) ? text : all))
    .replace(/```[\s\S]*?```/g, ' ') // code blocks
    // ⚠️ BOTH BRACKETS AND BOTH PARENS NEST ONE LEVEL, because a label may hold a pair and
    // a URL may hold a pair, and the flat versions matched NEITHER — they simply did not fire,
    // and the whole of `[Theo nghiên cứu [1]](https://e.com)` went into the deck, the meta
    // description, the OG card and the RSS summary as the characters somebody typed.
    // Wikipedia's own addresses carry the second shape: `…/wiki/A_(b)`.
    // ⚠️ NEVER ACROSS A BLANK LINE. Link text ends with its paragraph, and a pattern free to
    // cross one joined `[a` in one paragraph to `b](x)` in the next and deleted the gap between.
    // ⚠️ NEVER AT AN ESCAPED BRACKET. `\[a](b)` is what a save writes for the characters
    // `[a](b)` typed as prose, and reading it as a link left "\a" in the summary.
    // The backslash is CAPTURED, not looked behind for: a lookbehind runs at every character.
    .replace(/(\\?)!\[(?:[^\][\n]|\n(?![ \t]*\n)|\[[^\][]*\])*\]\((?:[^()\n]|\([^()]*\))*\)/g, (all, esc: string) => (old ? `${esc} ` : esc ? all : ' ')) // images
    .replace(/(\\?)\[((?:[^\][\n]|\n(?![ \t]*\n)|\[[^\][]*\])*)\]\((?:[^()\n]|\([^()]*\))*\)/g, (all, esc: string, text: string) => (old ? esc + text : esc ? all : text)) // links -> text
    // A footnote, both halves. The definition is a line of its own and belongs at the foot of
    // the piece, not in a summary of it; the reference is a number the summary cannot use.
    .replace(/^[ \t]*>?[ \t]*\[\^[^\]\s]+\]:.*$/gm, ' ')
    .replace(/\[\^[^\]\s]+\]/g, '')
    // A callout's tag, which is a marker and not a sentence: `> [!NOTE]` on its own line.
    .replace(/^[ \t]*>?[ \t]*\[![A-Za-z]+\][ \t]*$/gm, ' ')
    // html tags (e.g. video iframes), and the backslash a save puts in front of one written
    // in prose: `\<b>` left "\ bold\" in the summary of a post that read "bold" before it.
    // An address in angle brackets is a LINK whose text is the address, not a tag: it was
    // dropped from the summary as typed and came back after a save, which writes it bare.
    .replace(/<([a-z][a-z0-9+.-]{1,31}:[^\s<>]*|[^\s<>@]+@[^\s<>@]+)>/gi, (all, address: string) => (old ? all : address))
    .replace(/\\?<[^>]+>/g, (tag) => (old && tag[0] === '\\' ? '\\ ' : ' '))
    // Highlights -> the words inside them. BEFORE the bare-character strip below, which
    // would otherwise eat the `#` of a colour suffix and leave the colour NAME in the prose.
    .replace(INK_SYNTAX_GLOBAL, '$1')
    // The pen's other two gestures, for the same reason: an underline or a ring in the
    // opening sentence must not leak `++`, `@@` or a colour name into the deck.
    .replace(UNDER_SYNTAX_GLOBAL, '$1')
    .replace(RING_SYNTAX_GLOBAL, '$1')
    // Maths. This is the excerpt, the meta description, the OG card and the RSS summary, and
    // the failure it prevents is `\times` and `\frac` appearing in all four — the exact shape
    // of the bug the ink syntax shipped when this function did not know about `==`.
    //
    // A DISPLAY formula is dropped whole. It is a standalone equation, not part of a
    // sentence, and the alternative was read off the rendered page: a post opening with
    // `$$M \times V = P \times Q$$` produced the deck "M V = P Q Giải mã phương trình…",
    // which reads as broken prose above the title. Dropping it starts the deck at the first
    // real sentence, which is what a deck is.
    //
    // An INLINE formula keeps its operands, because it sits INSIDE a sentence: `**$M$
    // (Money Supply):**` must not summarise as " (Money Supply):". The control words go and
    // the letters stay — deliberately NOT mapped to their symbols, because a table turning
    // `\times` into × would be a second grammar to keep in step with Temml's, which is the
    // thing this file's own history argues hardest against.
    // An escaped `\$` is a typed dollar, not an opener (`\$a+b$` read "\a+b" until 09-30).
    .replace(/\\\$/g, '\uE010')
    .replace(MATH_SYNTAX_GLOBAL, (...m: (string | undefined)[]) =>
      isDisplayMatch(m) ? ' ' : stripTex(mathOf(m)))
    .replace(/\uE010/g, '$')
    // A LIST MARKER, and only at the head of a line. The bare-character strip below takes
    // `*` but not `-`, because a hyphen belongs inside "self-hosted" and between dates, so a
    // list written with asterisks counted nothing extra and the same list written with
    // hyphens counted one word per bullet. Found 2026-09-16 by making the editor's word count
    // and this one agree: they disagreed on `- one\n- two`, and this side was the wrong one.
    // It reaches further than the count: this is also the excerpt, the meta description, the
    // OG card and the RSS summary, so a post opening with a hyphen list had the hyphens in
    // all four. Anchored and followed by space, so nothing mid-sentence matches.
    .replace(/^[ \t]*(?:[-+]|\d+[.)])[ \t]+/gm, '')
    // A TABLE, anchored the same way and for the same reason as the list marker above. The
    // rule row is notation entire; the pipes are a grid, not words. Both were counted: a post
    // holding one four-cell table read fifteen words instead of four, so its reading time and
    // the panel beside the editor were wrong, and a post OPENING with a table put `| --- |`
    // into all four summaries.
    // The first line also takes a `---` divider; `***` and `___` go with the bare characters.
    //
    // ⚠️ `-+`, NOT `-{2,}`. GFM's delimiter row is "one or more hyphens" per cell, so `| - | - |`
    // is a table and `| --- | --- |` is the same table — and the two-or-more form read the first
    // one as CONTENT. The pipes then came off on the next line and the excerpt, the meta
    // description, the OG card and the RSS summary of any post opening with such a table all
    // began "a b - - 1 2". Found 2026-09-19 by reading an exported post rather than by a test:
    // every fixture here happened to be written with three hyphens, which is what an editor
    // produces and not what a person typing a small table by hand does.
    .replace(/^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/gm, ' ')
    .replace(/^([ \t]*>?[ \t]*)\|(.*)$/gm, (_m, head: string, rest: string) => head + rest.replace(/\|/g, ' '))
    // A BACKSLASH ESCAPE IS THE CHARACTER IT ESCAPES, and the serializer writes one in front of
    // every `_`, `*` and `[` it saves. Left as they were, `TBWA\\Chiat\\Day` reached the excerpt,
    // the meta description, the OG card and the RSS summary with both backslashes doubled, and
    // `snake\_case` as `snake\ case` (release review, 2026-09-23). Done LAST, after every rule
    // above has read the source as written, and parked in the private-use area across the one
    // strip below, so a character the author escaped on purpose is the one it keeps.
    // A BACKSLASH AT THE END OF A LINE IS A LINE BREAK, and it is the form the serializer
    // writes one in. The rule below knows a backslash before punctuation only, so every post
    // with a Shift+Enter in its opening lines carried the backslash into all four summaries.
    .replace(/\\\n/g, (all) => (old ? all : '\n'))
    .replace(/\\([!-/:-@[-`{-~])/g, (_m, c: string) => String.fromCharCode(0xe000 + c.charCodeAt(0)))
    // A NUMERIC CHARACTER REFERENCE IS ITS CHARACTER TOO, and the serializer writes these as
    // well: `&#32;` for a line indented like code, `&#91;` for a bracket that would open a
    // formula. The strip below took the `#`, so a saved poem line began "& 32;" in the excerpt,
    // the meta description, the OG card and the RSS summary. Parked the same way and for the
    // same reason. Named references stay as typed: resolving them needs the 2,231-name table,
    // and this file is in every admin bundle.
    .replace(/&#(?:(\d{1,7})|[xX]([0-9a-fA-F]{1,6}));/g, (all, dec: string | undefined, hex: string | undefined) => {
      if (old) return all
      const n = dec ? Number(dec) : parseInt(hex!, 16)
      if (n === 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return all
      return n >= 0x21 && n <= 0x7e ? String.fromCharCode(0xe000 + n) : String.fromCodePoint(n)
    })
    // A SETEXT UNDERLINE is notation, like the `#` it stands for. `---` goes with the divider
    // rule above; a row of `=` was left in, so "Title ========== First words" opened all four
    // summaries of a post whose title was underlined.
    .replace(/^[ \t]{0,3}=+[ \t]*$/gm, (all) => (old ? all : ' '))
    // ⚠️ AN UNDERSCORE INSIDE A WORD IS A CHARACTER. Emphasis cannot open or close there, so the
    // page prints `snake_case` whole, and this printed "snake case" — until the first save,
    // which escapes the underscore and so kept it. One body, two summaries.
    // ⚠️ `#` AND `>` ARE NOTATION ONLY AT THE HEAD OF A LINE, where they are a heading and a
    // quote. Stripped everywhere, "C# and F#" summarised as "C and F", "issue #12" as "issue 12"
    // and "a -> b" as "a - b", in the excerpt, the meta description, the OG card and the RSS
    // summary — and no save repaired it, because none of the three is escaped mid-line.
    .replace(/[#>]/g, (mark) => (old ? ' ' : mark))
    // The head of a line is whatever stands before its words: indentation of any depth, list
    // markers and quote marks in any order. Counting columns here (three at most) left the
    // `>` of a quote inside a list item in the summary, which is indented four or more.
    .replace(HEADING_AT_HEAD, (all, head: string, rest: string) => (old ? all : head + withoutClosingHashes(rest)))
    .replace(LINE_HEAD, (all) => (old ? all : all.replace(/>/g, ' ')))
    .replace(/[*`~]/g, ' ')
    .replace(/_/g, (underscore, at: number, all: string) =>
      !old && WORD_CHAR.test(all[at - 1] ?? '') && WORD_CHAR.test(all[at + 1] ?? '') ? underscore : ' ')
    .replace(/[\ue021-\ue07e]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xe000))
    .replace(/\s+/g, ' ')
    .trim()
}
