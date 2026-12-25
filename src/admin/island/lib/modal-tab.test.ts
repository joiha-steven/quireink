// Tab inside a panel that says `aria-modal="true"`: where the keyboard goes at each edge.
//
// happy-dom is registered for THIS FILE ONLY, the rule every island test follows.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { GlobalRegistrator } from '@happy-dom/global-registrator'

beforeAll(() => GlobalRegistrator.register())
afterAll(() => GlobalRegistrator.unregister())

const page = `
  <a href="/admin" id="behind">behind</a>
  <div data-scrim hidden>
    <section id="panel" role="dialog" aria-modal="true" tabindex="-1">
      <button id="one">one</button>
      <button id="gone" hidden>gone</button>
      <button id="off" disabled>off</button>
      <input id="r1" type="radio" name="pick"><input id="r2" type="radio" name="pick">
    </section>
  </div>
  <a href="/admin/log" id="after">after</a>`

const press = (shift = false): KeyboardEvent => {
  const e = new KeyboardEvent('keydown', { key: 'Tab', shiftKey: shift, bubbles: true, cancelable: true })
  document.activeElement!.dispatchEvent(e)
  return e
}
const at = (): string => (document.activeElement as HTMLElement).id
const el = (id: string): HTMLElement => document.getElementById(id)!

describe('Tab inside an aria-modal panel', () => {
  beforeAll(async () => {
    const { keepTabInModals } = await import('./modal-tab')
    keepTabInModals()
  })
  beforeEach(() => { document.body.innerHTML = page })

  it('leaves Tab alone while the panel is closed', () => {
    el('behind').focus()
    expect(press().defaultPrevented).toBe(false)
  })

  it('wraps forward from the last stop, a radio group counting as one', () => {
    document.querySelector<HTMLElement>('[data-scrim]')!.hidden = false
    el('r1').focus()
    expect(press().defaultPrevented).toBe(true)
    expect(at()).toBe('one')
  })

  it('wraps backward from the first stop and from the panel itself', () => {
    document.querySelector<HTMLElement>('[data-scrim]')!.hidden = false
    el('one').focus()
    press(true)
    expect(at()).toBe('r2')
    el('panel').focus()
    press(true)
    expect(at()).toBe('r2')
  })

  it('lets the browser move between stops in the middle', () => {
    document.querySelector<HTMLElement>('[data-scrim]')!.hidden = false
    el('one').focus()
    expect(press().defaultPrevented).toBe(false)
  })

  it('goes to the first stop from the panel itself, wherever the last click fell', () => {
    document.querySelector<HTMLElement>('[data-scrim]')!.hidden = false
    el('panel').focus()
    press()
    expect(at()).toBe('one')
  })

  it('pulls focus in when it was on the page behind', () => {
    document.querySelector<HTMLElement>('[data-scrim]')!.hidden = false
    el('after').focus()
    press()
    expect(at()).toBe('one')
    el('behind').focus()
    press(true)
    expect(at()).toBe('r2')
  })

  it('keeps the keyboard on a panel with nothing to land on', () => {
    document.body.innerHTML = '<a href="/" id="behind">x</a><div id="panel" aria-modal="true" tabindex="-1">words</div>'
    el('behind').focus()
    press()
    expect(at()).toBe('panel')
  })

  it('holds the inner panel when two are open', () => {
    document.body.innerHTML = '<div aria-modal="true"><button id="a">a</button>'
      + '<div aria-modal="true"><button id="b">b</button></div></div>'
    el('b').focus()
    expect(press().defaultPrevented).toBe(true)
    expect(at()).toBe('b')
  })
})
