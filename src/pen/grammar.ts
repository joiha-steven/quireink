// The pen's grammar: `==text==` highlights, `++text++` underlines, `@@word@@` rings, each
// with an optional `#colour` suffix naming one of the five inks — and the hash that deals a
// stroke its variant.
//
// IMPORT-FREE ON PURPOSE (one constant from `dies.ts` aside). Four parsers read this grammar:
// the engine's inline parser (`md/inline-pen.ts`), the editor's typing
// rules (`admin/editor/input-rules.ts`) and `toPlainText` for excerpts. Each is
// built from the one regex SOURCE exported here rather than restating it — the two that were
// once written out separately drifted within the hour, and `toPlainText` put the word "green"
// into every excerpt of a post that used a colour suffix.
//
// The markup is deliberately the ONLY thing the parsers decide. What the stroke looks like is
// CSS (`pen/ink.css.ts`), because rendered bodies are cached under a hash of their Markdown:
// a stroke baked into the HTML could not be restyled without evicting every cached body.
import { PEN_SHORT_CHARS, PEN_SHORT_FROM } from '@/pen/dies-kit'

/**
 * The five pigments, and the order is the order they are offered in.
 *
 * Five and not four: the reference photo's box holds four (yellow, orange, green, pink) and
 * blue is the one colour that could not be measured off the paper, only off the box's tab.
 * It is carried anyway because four inks leave no cool colour at all, and a highlight that
 * marks a DEFINITION reads wrong in every one of the four warm-to-mid options.
 */
export const INKS = ['yellow', 'green', 'pink', 'blue', 'orange'] as const

export type Ink = (typeof INKS)[number]

/** Yellow is what a bare `==text==` means, and it is the pen anyone reaches for first. */
export const DEFAULT_INK: Ink = 'yellow'

export const isInk = (v: unknown): v is Ink => INKS.includes(v as Ink)

/**
 * `==` … `==`, with an optional `#colour` immediately after the closing pair.
 *
 * Two guards keep it from eating ordinary prose:
 *
 *  - The opening `==` must be followed by a character that is neither whitespace nor `=`, and
 *    the content must END on one. Without that, `a == b and c == d` highlights " b and c " —
 *    arithmetic and shell snippets in running text are common enough that this is the
 *    difference between a feature and a trap. Same rule GFM uses for `~~strikethrough~~`.
 *  - `(?!=)` on the close, so a run of three or more `=` is not a highlight.
 *
 * `[\s\S]` deliberately includes a newline: a highlighted sentence wrapped across two source
 * lines is one stroke. It cannot cross a BLANK line, because that ends the paragraph and this
 * tokenizer only sees one block's inline content. A run of `=` on its own line — a setext H1
 * underline — never reaches here; the block tokenizer has already claimed it.
 *
 * ⚠️ Exported AS SOURCE because four readers exist: marked here, markdown-it in the editor,
 * the editor's typing rule, and `toPlainText` for excerpts. Not tidiness — the two that were
 * once written out separately drifted within the hour, and `toPlainText` put the word "green"
 * into every excerpt of a post that used a colour suffix. Group 1 is the words, group 2 the
 * colour.
 */
const STROKE = `==(?=[^\\s=])([\\s\\S]*?[^\\s=])==(?!=)`

export const INK_SYNTAX_SOURCE = `${STROKE}(?:#(${INKS.join('|')})\\b)?`

/**
 * The same grammar with the colour NOT captured, so the words are the last capture group.
 *
 * This exists for the editor's typing rules alone, and only because of a convention that is
 * invisible until it bites: `markInputRule` in `admin/editor/input-rules.ts` takes
 * `match[match.length - 1]` as the text to mark — the convention it inherited from the package
 * that wrote that helper before it. With the colour captured last, typing `==go tay==#pink` marked the word "pink"
 * and DELETED "go tay" — the rule did exactly what it promises, on the wrong group. Seen by
 * typing into the real editor; every unit test still passed, because the tests exercise the
 * parser and the serializer rather than the keystrokes between them.
 */
export const INK_SYNTAX_CONTENT_LAST = `${STROKE}(?:#(?:${INKS.join('|')})\\b)?`

/** Pull the colour off a match of either form. */
export const inkOf = (raw: string): Ink => {
  const m = /#([a-z]+)$/.exec(raw)
  return m && isInk(m[1]) ? m[1] : DEFAULT_INK
}

/**
 * The same grammar, unanchored and global, for flattening a body to plain text.
 *
 * Seen on the page, not deduced: before `toPlainText` used this, the excerpt above the very
 * first test post read `==mang dấu vết của người đọc==` — and since that function strips `#`
 * as a bare character, `==quote==#green` came out as `==quote== green`, putting the word
 * "green" into the deck, the meta description, the OG card and the RSS summary.
 */
export const INK_SYNTAX_GLOBAL = new RegExp(INK_SYNTAX_SOURCE, 'g')

/**
 * FNV-1a of the gesture's source, folded to a pen-variant number — from the SHORT half of
 * the deck when the words inside the fences run to four or so, from the long half otherwise.
 * A hand does different things to a word and to a sentence (`dies-highlight.ts`), and the
 * only place that knows which it is marking is here, at render time. Stable by construction:
 * cached bodies carry the number.
 */
/**
 * The two respellings a save makes of a gesture, undone before it is hashed (2026-09-30).
 *
 * `==x==#yellow` is saved as `==x==`, because yellow is the highlighter's default and the
 * editor cannot tell a named default from none; and emphasis covering the same words as the
 * stroke is saved OUTSIDE it, `@@**x**@@` coming back as `**@@x@@**`. Each changed the source,
 * so one save re-dealt the stroke under an unchanged phrase: six of 38 seeded posts drew
 * differently after it. A gesture already spelled the way a save spells it hashes exactly as
 * before; only these two shapes move, once, to the number a save would give them anyway.
 *
 * On the RAW source, before escapes are resolved: an escaped `\*` is a character the author
 * wants seen, not emphasis, and must not be unwrapped.
 */
function sameGesture(raw: string): string {
  const m = /^(==|\+\+|@@)([\s\S]*)\1(#[a-z]+)?$/.exec(raw)
  if (!m) return raw
  const fence = m[1]!
  let inner = m[2]!
  const suffix = fence === '==' && m[3] === '#yellow' ? '' : (m[3] ?? '')
  // Only a pair around the WHOLE run: `**a** and **b**` is two emphases, and stays as it is.
  for (let w; (w = /^(\*\*|__|~~|\*|_)([\s\S]+)(?<!\\)\1$/.exec(inner)) && !w[2]!.includes(w[1]!); ) inner = w[2]!
  return fence + inner + fence + suffix
}

export function penSeed(raw: string): number {
  // ⚠️ THE SPELLING IS NORMALISED FIRST, because the same words reach this twice spelled two
  // ways. `==5*3==` is what the author typed; a save writes `==5\*3==`, since the serializer
  // escapes `*` wherever it stands. Hashing the raw source made those two different gestures,
  // so the stroke under an unchanged phrase changed shape on the first save — measured as
  // `data-pen="71"` becoming `data-pen="79"` with the text identical. It also crossed the
  // short/long line, because a backslash counts toward the length and a reader never sees it.
  //
  // Resolving the escapes costs nothing for the gestures that have none, which is nearly all
  // of them: the number under every phrase without a backslash in it is the number it was.
  const text = sameGesture(raw).replace(/\\([!-/:-@[-`{-~])/g, '$1')
  let h = 0x811c9dc5
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  const inner = text.replace(/^(==|\+\+|@@)/, '').replace(/(==|\+\+|@@)(#[a-z]+)?$/, '')
  const half = inner.length <= PEN_SHORT_CHARS ? PEN_SHORT_FROM : 0
  return half + (h >>> 0) % PEN_SHORT_FROM
}

/* ------------------------------------------------------------------------------------- *
 * The pen's other two gestures, same grammar shape, same guards, same four readers:
 *
 *   `++text++`  — an underline, drawn in pencil unless a `#colour` names one of the five
 *                 inks. `<u>` on purpose: it is HTML's "unarticulated annotation", and a
 *                 feed reader that knows no CSS still shows an underline.
 *   `@@text@@`  — a ring around a word, drawn in red ballpoint unless a `#colour` says
 *                 otherwise. `<mark data-form="o">`: ringing a word IS marking it, and the
 *                 same feed reader degrades it to a visible mark.
 *
 * The opening pair may not touch whitespace and a triple is not a gesture, exactly as with
 * `==` — which keeps `C++ and ++i`, `x @@ y` and email-adjacent `@` runs out of the pen's
 * reach. Unlike the highlighter, a NAMED default is still an attribute here: `#yellow` on
 * an underline is a choice (the default is graphite), so it is never elided.
 * ------------------------------------------------------------------------------------- */

const UNDER = `\\+\\+(?=[^\\s+])([\\s\\S]*?[^\\s+])\\+\\+(?!\\+)`
const RING = `@@(?=[^\\s@])([\\s\\S]*?[^\\s@])@@(?!@)`

export const UNDER_SYNTAX_SOURCE = `${UNDER}(?:#(${INKS.join('|')})\\b)?`
export const UNDER_SYNTAX_CONTENT_LAST = `${UNDER}(?:#(?:${INKS.join('|')})\\b)?`
export const UNDER_SYNTAX_GLOBAL = new RegExp(UNDER_SYNTAX_SOURCE, 'g')
export const RING_SYNTAX_SOURCE = `${RING}(?:#(${INKS.join('|')})\\b)?`
export const RING_SYNTAX_CONTENT_LAST = `${RING}(?:#(?:${INKS.join('|')})\\b)?`
export const RING_SYNTAX_GLOBAL = new RegExp(RING_SYNTAX_SOURCE, 'g')

/** The character each gesture is fenced with, doubled. */
export const PEN_MARK = { ink: '=', underline: '+', ring: '@' } as const

/**
 * Where the LAST pair that could close a gesture starts, or -1: a pair with a character
 * before it that is neither whitespace nor the mark, and no third mark after it. The closing
 * half of the three patterns above, read backwards from the end.
 *
 * ⚠️ AN OPENER PAST THIS POINT CANNOT MATCH, AND TRYING IS WHAT MADE A PARAGRAPH QUADRATIC.
 * `==c` opens a highlight, and with nothing to close it the pattern read to the end of the
 * text before giving up, once per opener: `a == b ==c ` repeated to 88 KB took 415 ms to
 * parse and as long again to save (2026-12-25). An opener at `pos` needs a closer at
 * `pos + 3` or later, and one that has it always matches, so asking this first costs one
 * backward scan per text and changes no answer.
 */
export function lastPenCloser(text: string, mark: '=' | '+' | '@'): number {
  const pair = mark + mark
  for (let at = text.lastIndexOf(pair); at > 0; at = text.lastIndexOf(pair, at - 1)) {
    const before = text[at - 1]!
    if (text[at + 2] !== mark && before !== mark && !/\s/.test(before)) return at
  }
  return -1
}

