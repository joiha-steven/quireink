// WHAT ONE PIECE OF TEXT MAY BE WRITTEN AS.
//
// Split out of `to-markdown.ts` on 2026-09-21, when a fix to its line-start rules put that file
// over the 400-line ceiling. The seam is the one that file's own header already names:
// "Escaping is the other half." Everything left there decides STRUCTURE — which block follows
// which, how a list indents, where a table's pipes go. Everything here decides what a run of
// characters has to become so that reading it back produces the same characters.
//
// The two are read at different moments. Somebody chasing a paragraph that split in half comes
// here; somebody chasing a list that lost its nesting does not.

import type { Inline } from './ast'
import { entityStarts } from './entity'
import { INK_SYNTAX_GLOBAL, RING_SYNTAX_GLOBAL, UNDER_SYNTAX_GLOBAL, lastPenCloser } from '@/pen/grammar'
import { labelText, loneBrackets } from './label'
import { MATH_SYNTAX_SOURCE } from './math-syntax'
import { parseInline } from './inline'

/**
 * Where a pen stroke WOULD be found on the way back in — the only places worth a backslash.
 *
 * ⚠️ IT ASKS THE GRAMMAR RATHER THAN RESTATING IT, which is the rule `pen/grammar.ts` states
 * about itself and the one this function got wrong twice. A first version escaped every `==`,
 * so `x == y and z == w` came back as `x \== y and z \== w` — an author opening their own post
 * to find backslashes they never typed. A second version escaped a pair followed by a
 * non-space, which is the OPENING guard, and that escaped `++i` in `C++ và ++i` where no
 * closing pair exists anywhere and no stroke could ever form.
 *
 * A pair is only dangerous when the whole shape is there. Running the three real patterns says
 * so exactly, and it stays true the day the grammar changes: over-escaping corrupts what the
 * writer sees, under-escaping corrupts what the next read produces, and only the grammar knows
 * where the line is.
 */
export function penOpeners(text: string): Set<number> {
  const at = new Set<number>()
  for (const [re, mark] of [[INK_SYNTAX_GLOBAL, '='], [UNDER_SYNTAX_GLOBAL, '+'], [RING_SYNTAX_GLOBAL, '@']] as const) {
    // Nothing opens past the last pair that could close (`lastPenCloser` has the measurement),
    // so the search stops there instead of reading to the end once per opener.
    const last = lastPenCloser(text, mark)
    if (last === -1) continue
    const reach = text.slice(0, last + 2)
    re.lastIndex = 0
    for (let m = re.exec(reach); m !== null; m = re.exec(reach)) at.add(m.index)
  }
  return at
}

/**
 * The `$` signs that would OPEN A FORMULA on the next parse, found on the raw text the way the
 * pen's openers are. Only those: a price is a price, and `$5 and $6` stays as typed because the
 * dollar rules already refuse it. A match is escaped at its opener and the search resumes one
 * character on, which is what the next parse does once that opener is text (release review,
 * 2026-09-23: `\$x\$` saved as `$x$` and came back a formula). The backslash forms need
 * nothing here, since every backslash is escaped already.
 */
function dollarOpeners(text: string): Set<number> {
  const at = new Set<number>()
  if (!text.includes('$')) return at
  const re = new RegExp(MATH_SYNTAX_SOURCE, 'g')
  for (let from = 0; ;) {
    re.lastIndex = from
    const m = re.exec(text)
    if (m === null) break
    if (text[m.index] !== '$') { from = m.index + m[0].length; continue }
    at.add(m.index)
    const pair = text[m.index + 1] === '$'
    if (pair) at.add(m.index + 1)
    from = m.index + (pair ? 2 : 1)
  }
  return at
}

const hasStrike = (nodes: Inline[]): boolean => nodes.some((n) =>
  n.type === 'strike' || ('children' in n && Array.isArray(n.children) && hasStrike(n.children as Inline[])))

/**
 * Whether the tildes in this text would STRIKE on the next parse, asked of the parser itself.
 * One `~` strikes in this dialect, so escaping them all would put a backslash in front of every
 * "~5 minutes"; the flanking rules decide, and they are the parser's, so the parser answers.
 * Every other marker is flattened to `.` first — the same punctuation class for flanking — so
 * only a strike can come of it. Two tildes at the least, or there is nothing to pair.
 */
function strikeForms(text: string): boolean {
  let tildes = 0
  for (const ch of text) if (ch === '~' && ++tildes === 2) break
  if (tildes < 2) return false
  return hasStrike(parseInline(text.replace(/[\\`*_[\]<>!&$]/g, '.')))
}

/**
 * The pairing decided for the label being written, consumed by `escapeText` as it reaches each
 * bracket. ⚠️ A LABEL ENDS AT THE FIRST UNESCAPED `]`, so the rule below — escape the opening
 * bracket, never the closing one — destroyed any link whose text held one. `md/label.ts` has
 * the measurement, and why escaping both is the trap next door rather than the repair.
 */
let labelMarks: { lone: Set<number>; seen: number } | null = null

/**
 * A link's label or an image's alt text, with only its unpartnered brackets escaped.
 *
 * Held and restored rather than cleared, because a label can hold an image whose alt is a label
 * of its own: the inner one must give the outer its count back, not a fresh one.
 */
/**
 * ⚠️ THE SCOPE IS HANDED BACK, not the rendered label, and that is what keeps this file from
 * importing the one that imports it. Serialising a label needs `inlineToMarkdown`, which is
 * structure and lives next door; what is needed HERE is only the bracket bookkeeping. So the
 * caller opens a scope, renders, and closes it.
 */
export function openLabel(nodes: Inline[]): { lone: Set<number>; seen: number } | null {
  const held = labelMarks
  labelMarks = { lone: loneBrackets(labelText(nodes)), seen: 0 }
  return held
}

export function closeLabel(held: { lone: Set<number>; seen: number } | null): void {
  labelMarks = held
}

/**
 * THE SECOND SPELLING, for a run of text the ordinary one could not keep as text.
 *
 * The rules below escape the least that works, and each was measured on one text node. Three
 * shapes get past them, all found by typing them into the editor and saving (2026-12-25):
 *
 *     [a-z\] is a class      ->  \[a-z\\]            `\[` is written for the bracket, the author's
 *                                                    own backslash meets the `]`, and that is a
 *                                                    display formula: the words left the page
 *     $$$$ is dear, $$ fair   ->  $\$\$$ is dear…      the escapes become the BODY of a formula
 *     a ++b / c++ d           ->  a ++b\ c++ d         two lines, one underline across the break
 *
 * `to-markdown.ts` reads back every run that could hold one of these and, when the notation it
 * finds is not the notation it wrote, writes the run again with this on. Then nothing is left
 * to pair: a bracket is its character reference, since `\[` is half of a formula and `[` is
 * half of a link; every `$` and `~` takes a backslash of its own; and every `=`, `+` and `@`
 * standing beside its twin or at an end of its text is its character reference too. Uglier
 * source, in a paragraph that would otherwise lose its words.
 */
let strict = false

/** Run `write` with the second spelling on, and put the first one back whatever happens. */
export function strictly<T>(write: () => T): T {
  const held = strict
  strict = true
  try {
    return write()
  } finally {
    strict = held
  }
}

/**
 * Whether any TEXT written since `watchPairs()` could be half of notation nobody meant: a
 * dollar or a doubled pen character. Real strokes and formulas do not count, so a post drawn
 * all over with the pen is not parsed twice on a save — only the paragraph whose own words
 * spell one of these is.
 */
let pairable = false
const PAIRABLE = /\$|==|\+\+|@@|~/

export function watchPairs(): void {
  pairable = false
}

/** Said by the writer of a stroke whose words touch its fence with the fence's own character. */
export function flagPairs(): void {
  pairable = true
}

export function sawPairs(): boolean {
  return pairable
}

const BRACKET_REF: Record<string, string> = { '[': '&#91;', ']': '&#93;' }
const MARK_REF: Record<string, string> = { '=': '&#61;', '+': '&#43;', '@': '&#64;' }
/**
 * Stands for the opening bracket while a run is written in the second spelling, and becomes
 * `&#91;` on the way out. A private-use character, so the rule that puts `[^1]` and `[!NOTE]`
 * back can tell a bracket this file wrote from a `&#91;` the author typed, which is theirs.
 */
const OPEN_BRACKET = 0xe05b

/** The first private-use character from `OPEN_BRACKET` on that this text does not hold. */
function unusedMark(value: string): string {
  let code = OPEN_BRACKET
  while (value.includes(String.fromCharCode(code))) code++
  return String.fromCharCode(code)
}

/**
 * A line indented four columns or more is an indented code block, so its first whitespace
 * character is written as an entity, which reads back as the same character and opens nothing.
 *
 * A writer indenting a poem line with four spaces or a tab saved it as code: the page showed a
 * grey block and the next open made it a code-block node (2026-09-30). Fewer than four columns
 * is a paragraph's own indent and is left as typed.
 */
function unindent(line: string): string {
  const lead = /^[ \t]*/.exec(line)![0]
  if (lead.length === line.length) return line
  let col = 0
  for (const ch of lead) col = ch === '\t' ? col + 4 - (col % 4) : col + 1
  if (col < 4) return line
  return (line[0] === '\t' ? '&#9;' : '&#32;') + line.slice(1)
}

/**
 * Escape what would otherwise be read as syntax on the way back in.
 *
 * POSITIONAL, not blanket. A `#` is a heading only at the start of a line; a `-` is a bullet
 * only there too; `.` after digits opens an ordered list only there. Escaping them everywhere
 * is what fills a paragraph with backslashes — and the characters that ARE syntax anywhere
 * (`*`, `_`, `[`, `` ` ``, `<`, `&`) are the short list below.
 */
export function escapeText(value: string, atLineStart: boolean): string {
  // ⚠️ THE CLOSING BRACKET IS NOT ESCAPED, and that is a rule about THIS blog rather than
  // about Markdown. `\[ … \]` is display maths here (ADR 0020), so a serializer that escapes
  // both brackets turns any `[word]` in ordinary prose into a formula on the SECOND save:
  //
  //     [two][missing]   →   \[two\]\[missing\]   →   $$two$$$$missing$$
  //
  // Caught by the round trip on `golden/corpus/reference-links.md`, which is exactly what a
  // round trip is for — the first save looked fine.
  //
  // Escaping only the opening bracket is enough and is safe: `\[two]` reads back as the text
  // `[two]`, it cannot open a link, and it is not a formula because a formula needs `\]`.
  // `>` is likewise left alone here and handled at the start of a line below, where it is the
  // only place it means anything.
  //
  // The pen's three pairs come first and are computed on the RAW text, because they are found
  // by position and every escape inserted before them would move the positions.
  if (PAIRABLE.test(value)) pairable = true
  const strokes = penOpeners(value)
  // `&` IS ESCAPED ONLY WHERE IT OPENS AN ENTITY, for the reason on `entityStarts`: a bare
  // ampersand means nothing in Markdown, and `M&A` coming back as `M\&A` is a backslash the
  // author never typed, in 44 of this blog's 92 posts.
  const entities = entityStarts(value)
  const dollars = dollarOpeners(value)
  const strike = strikeForms(value)
  // Only the second spelling needs the stand-in, and it is one the text is known not to hold:
  // a fixed U+E05B, swapped on every run, published a pasted icon-font glyph as `[`.
  const openBracket = strict ? unusedMark(value) : ''
  let out = ''
  for (let i = 0; i < value.length; i++) {
    const marked = strokes.has(i) || entities.has(i) || dollars.has(i)
    if (marked) out += '\\'
    const ch = value[i]!
    if (labelMarks !== null && (ch === '[' || ch === ']')) {
      out += labelMarks.lone.has(labelMarks.seen++) ? (strict ? (ch === '[' ? openBracket : BRACKET_REF[ch]!) : `\\${ch}`) : ch
      continue
    }
    if (strict) {
      // A pen character beside its twin, or at either end of the text, where it would meet a
      // stroke's own fence: `C++` underlined was written `++C++++`, which is no stroke at all.
      // Its character reference, since the pen's grammar does not read a backslash.
      const pen = (ch === '=' || ch === '+' || ch === '@')
        && (value[i - 1] === ch || value[i + 1] === ch || i === 0 || i === value.length - 1)
      if (ch === '[') { out += openBracket; continue }
      if (pen && !marked) { out += MARK_REF[ch]!; continue }
      if ((ch === '$' || ch === '~') && !marked) { out += `\\${ch}`; continue }
    }
    out += /[\\`*_[<]/.test(ch) || (strike && ch === '~') ? `\\${ch}` : ch
  }
  // ⚠️ EVERY LINE INSIDE THE VALUE, not only the first — and ⚠️ NOTHING REACHABLE PUTS ONE
  // THERE TODAY, which is said out loud rather than left for the next reader to discover.
  //
  // `atLineStart` answers "does this NODE begin a line", which is a different question from
  // "is this position a line start". A text node holding its own newline would have its
  // continuation escaped by neither, so a paragraph whose second line began `#`, `>`, `-`, `+`
  // or `1.` came back as TWO BLOCKS on the next parse: the author's one paragraph split into a
  // paragraph and a heading. Reproduced by building the node by hand — four of six shapes broke
  // it, and the two that survived did so only by having trailing text on the line.
  //
  // All three real callers avoid the shape, and each was checked on 2026-09-21 rather than
  // assumed: the parser emits `softbreak` nodes (`parse('a\nb')` has three children, not one),
  // `from-editor.ts` splits on `\n` before it ever reaches here, and `import/convert.ts`
  // collapses HTML whitespace to spaces. So this is the SMTP-header argument rather than a
  // live fix: the rule belongs to the code that writes the format, not to the three callers
  // that happen to be careful. A fourth — a paste handler, another importer — gets it free.
  //
  // Guarded on a `\n` being there at all, so the ordinary text node pays one `includes` and
  // not three global regexes.
  if (out.includes('\n')) {
    out = out.split('\n').map((line, i) => (i === 0 ? line : unindent(line))).join('\n')
    out = out.replace(/\n(\s*)([#>+-])/g, '\n$1\\$2')
    out = out.replace(/\n(\s*)(\d+)([.)])/g, '\n$1$2\\$3')
    // A RUN OF `=` ON ITS OWN LINE is a setext underline, which would eat the line above it.
    // Escaped only in that exact shape: `=` is ordinary punctuation everywhere else, and a
    // backslash the author never typed is the failure the `&` rule above was written to avoid.
    out = out.replace(/\n(\s*)(=+)(?=\n|$)/g, '\n$1\\$2')
    // Three tildes open a fence, the same as three backticks — and backticks are always
    // escaped, tildes are not.
    out = out.replace(/\n(\s*)(~{3,})/g, '\n$1\\$2')
    out = out.replace(/\n(\s*)\$\$/g, '\n$1\\$$$$')
  }
  if (atLineStart) {
    out = unindent(out)
    out = out.replace(/^(\s*)([#>+-])/, '$1\\$2')
    out = out.replace(/^(\s*)(~{3,})/, '$1\\$2')
    // Two dollars at the start of a line open a display formula as a BLOCK, which ends the
    // paragraph: `$$$$` typed on a line of its own came back an empty formula (2026-12-25).
    out = out.replace(/^(\s*)\$\$/, '$1\\$$$$')
    out = out.replace(/^(\s*)(\d+)([.)])/, '$1$2\\$3')
    // The same setext rule as above, for a node that begins its line after a break.
    out = out.replace(/^(\s*)(=+)(?=\n|$)/, '$1\\$2')
  }
  // ⚠️ TWO SHAPES COME BACK OUT, and leaving them escaped is the exact bug that cost 19 of 45
  // golden fixtures in August. A footnote reference `[^1]` and a callout's `[!NOTE]` live in
  // the document as plain text — neither has a node — so the bracket escaping above turns them
  // into `\[^1\]` and `\[!NOTE\]` on save. Worse than literal text: `\[…\]` is LaTeX display
  // maths, which this renderer supports, so a footnote reference published as a line break and
  // an EMPTY FORMULA in the middle of a sentence, and `[!NOTE]` came out as MathML spelling
  // the letters. The repair is `ReaderSyntax.ts`'s, and it is the smallest one that is true:
  // un-escape the two COMPLETE shapes the renderer treats as syntax. A lone `\[`, a half
  // written `\[^` — still escaped.
  if (!strict) return out.replace(/\\\[\^([^\][\\]+)\]/g, '[^$1]').replace(/\\\[!([^\][\\]+)\]/g, '[!$1]')
  return out.replace(new RegExp(`(?:\\\\\\[|${openBracket})([\\^!])([^\\][\\\\${openBracket}]+)\\]`, 'g'), '[$1$2]')
    .replaceAll(openBracket, BRACKET_REF['[']!)
}
