// TAB STAYS INSIDE WHATEVER SAYS `aria-modal="true"`.
//
// `aria-modal` tells a screen reader the rest of the page is inert. Nothing made it so for the
// keyboard: every panel took focus when it opened, and the next Tab walked out of it into the
// rail and the list behind. Measured 2026-12-25 with thirty presses of Tab from an open panel:
// the time machine left it on 29 of them, the series drawer on 3, the command palette on all 12.
//
// ONE listener on the document rather than one per panel, so a panel added later is held
// because of the attribute it already has to carry, not because somebody remembered a call.
// A native `<dialog>` opened with `showModal()` carries no `aria-modal` and is not touched: the
// browser already holds focus inside it.
import { composing } from '@/admin/components/composing'

const STOPS = 'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]'

/** On the page: no `hidden` on it or above it, and drawn where the engine can say so. */
const shown = (el: HTMLElement): boolean =>
  el.closest('[hidden]') === null && (typeof el.checkVisibility !== 'function' || el.checkVisibility())

/** Every element Tab would land on inside `panel`, in document order. */
export function tabStops(panel: HTMLElement): HTMLElement[] {
  return [...panel.querySelectorAll<HTMLElement>(STOPS)].filter((el) =>
    el.tabIndex >= 0 && !(el as HTMLButtonElement).disabled && shown(el))
}

/** The open modal panel the keyboard belongs to: the innermost one holding focus, else the last. */
export function openModal(doc: Document = document): HTMLElement | null {
  const open = [...doc.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(shown)
  const holding = open.filter((p) => p.contains(doc.activeElement))
  return holding[holding.length - 1] ?? open[open.length - 1] ?? null
}

/** One radio group is one stop: Tab leaves the whole group, whichever button has focus. */
const sameStop = (a: HTMLElement, b: HTMLElement): boolean =>
  a === b || (a instanceof HTMLInputElement && b instanceof HTMLInputElement
    && a.type === 'radio' && b.type === 'radio' && a.name !== '' && a.name === b.name && a.form === b.form)

/** Where focus goes instead of leaving `panel`, or null when the browser's own Tab stays inside. */
export function tabTarget(panel: HTMLElement, active: Element | null, back: boolean): HTMLElement | null {
  const stops = tabStops(panel)
  // Nothing to land on: the panel itself keeps the keyboard.
  if (stops.length === 0) return panel
  const first = stops[0]!
  const last = stops[stops.length - 1]!
  if (!(active instanceof HTMLElement) || !panel.contains(active)) return back ? last : first
  // From the panel itself the browser would go on from wherever the last click fell, which
  // after the last button is the page behind. So the panel's own focus always goes to an edge.
  if (active === panel) return back ? last : first
  return sameStop(active, back ? first : last) ? (back ? last : first) : null
}

/** Call once per page. */
export function keepTabInModals(): void {
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Tab' || composing(e) || e.altKey || e.ctrlKey || e.metaKey) return
    const panel = openModal()
    if (!panel) return
    const to = tabTarget(panel, document.activeElement, e.shiftKey)
    if (!to) return
    e.preventDefault()
    to.focus()
  }, true)
}
