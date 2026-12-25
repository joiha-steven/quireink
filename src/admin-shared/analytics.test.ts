// The three pieces of analytics arithmetic, at the edges where each one can print something
// false. Every case here is a shape that reached a screen at some point: a flag from a
// country field holding something that is not a country, "0s" printed as "0m 0s", and a
// trend arrow against a baseline of nothing.
import { describe, expect, it } from 'bun:test'
import { flag, formatDuration, trendOf } from '@/admin-shared/analytics'
import { LANG_CODES } from '@/locales/langs'
import type { SiteLang } from '@/types'

// What every language prints for 59 seconds, two minutes, and a minute and 52 seconds. These are
// the words `Intl.DurationFormat` gave on the production runtime (Bun on Linux, ICU 75.1 and
// 79.1) when they were written down in `locales/admin/`; a Mac's ICU 78.1 gave "1ph 52gi" for
// the Vietnamese and different words in five more languages, on the same commit.
const DWELL: Record<SiteLang, [string, string, string]> = {
  en: ['59s', '2m', '1m 52s'],
  vi: ['59 giây', '2 phút', '1 phút 52 giây'],
  de: ['59 Sek.', '2 Min.', '1 Min., 52 Sek.'],
  ja: ['59s', '2m', '1m52s'],
  zh: ['59秒', '2分钟', '1分钟52秒'],
  ko: ['59초', '2분', '1분 52초'],
  fr: ['59s', '2min', '1min 52s'],
  es: ['59s', '2min', '1min 52s'],
  pt: ['59 s', '2 min', '1 min 52 s'],
  it: ['59s', '2min', '1min 52s'],
  ru: ['59 с', '2 мин', '1 мин 52 с'],
}

const dwellOf = (lang: SiteLang): string[] => [59_000, 120_000, 112_000].map((ms) => formatDuration(ms, lang))

// FIRST in the file on purpose: a formatter built from `Intl` is kept per language, so this has
// to run before anything else asks for one, or it would test the keeper rather than the source.
describe('the dwell-time words belong to the repository, not to the machine', () => {
  it('prints the same words whatever the host ICU would answer', () => {
    const intl = Intl as unknown as Record<string, unknown>
    const kept = { duration: intl.DurationFormat, number: intl.NumberFormat }
    class Drift { format(): string { return 'drift' } }
    intl.DurationFormat = Drift
    intl.NumberFormat = Drift
    try {
      for (const lang of LANG_CODES) expect([lang, ...dwellOf(lang)]).toEqual([lang, ...DWELL[lang]])
    } finally {
      intl.DurationFormat = kept.duration
      intl.NumberFormat = kept.number
    }
  })

  it('says all eleven languages exactly', () => {
    for (const lang of LANG_CODES) expect([lang, ...dwellOf(lang)]).toEqual([lang, ...DWELL[lang]])
  })
})

describe('the flag beside a country', () => {
  it('turns a two-letter code into regional indicators', () => {
    expect(flag('VN')).toBe('🇻🇳')
    expect(flag('vn')).toBe('🇻🇳')
  })

  // `topCountries` carries whatever the lookup wrote, and that has included 'Unknown' and ''.
  // A row is still a row; it simply has no flag on it.
  it('says nothing for anything that is not a code', () => {
    for (const bad of ['', 'U', 'USA', 'Unknown', '12', 'V1']) expect(flag(bad)).toBe('')
  })
})

describe('how long somebody stayed', () => {
  it('counts seconds under a minute', () => {
    expect(formatDuration(1_000, 'en')).toBe('1s')
    expect(formatDuration(59_400, 'en')).toBe('59s')
  })

  it('drops the seconds when there are none, rather than printing "2m 0s"', () => {
    expect(formatDuration(120_000, 'en')).toBe('2m')
    expect(formatDuration(125_000, 'en')).toBe('2m 5s')
    expect(formatDuration(120_000, 'vi')).toBe('2 phút')
  })

  // Nothing measured and nothing to say are the same string here; the CALLER decides whether
  // to print an em-dash instead, which the top-pages table does and the headline band does not.
  it('answers zero seconds for missing, zero and negative', () => {
    expect(formatDuration(undefined, 'en')).toBe('0s')
    expect(formatDuration(0, 'en')).toBe('0s')
    expect(formatDuration(400, 'en')).toBe('0s')
    expect(formatDuration(-5_000, 'vi')).toBe('0 giây')
  })

  // It printed "1m 52s" in all eleven languages: English unit letters on a Vietnamese dashboard.
  it('speaks the admin language', () => {
    expect(formatDuration(112_000, 'en')).toBe('1m 52s')
    expect(formatDuration(112_000, 'vi')).toBe('1 phút 52 giây')
    expect(formatDuration(112_000, 'de')).toBe('1 Min., 52 Sek.')
    expect(formatDuration(112_000, 'ja')).toBe('1m52s')
    expect(formatDuration(112_000, 'ko')).toBe('1분 52초')
    expect(formatDuration(112_000, 'zh')).toBe('1分钟52秒')
    for (const lang of LANG_CODES) {
      const out = formatDuration(112_000, lang)
      expect(out).toContain('52')
      expect(out).toMatch(/^1\D/)
    }
  })
})

describe('the trend arrow', () => {
  it('reads a rise and a fall', () => {
    expect(trendOf(120, 100)).toEqual({ up: true, label: '20%' })
    expect(trendOf(80, 100)).toEqual({ up: false, label: '20%' })
  })

  it('draws nothing when an arrow would be a lie', () => {
    expect(trendOf(100, undefined)).toBeNull()
    expect(trendOf(100, 0)).toBeNull()
    expect(trendOf(100, 100)).toBeNull()
  })

  // Rounding, not truncation: a change of 0.4% is no change to a reader and gets no arrow.
  it('says nothing for a change that rounds to nothing', () => {
    expect(trendOf(1004, 1000)).toBeNull()
    expect(trendOf(1005, 1000)).toEqual({ up: true, label: '1%' })
  })

  // It capped at ">999%" until 2026-09-23, which read as a broken counter. From three times up a
  // rise is said the way anybody says it.
  it('says a large rise as a multiple, never a four-digit percentage', () => {
    expect(trendOf(299, 100)).toEqual({ up: true, label: '199%' })
    expect(trendOf(300, 100)).toEqual({ up: true, label: '×3' })
    expect(trendOf(450, 100)).toEqual({ up: true, label: '×4.5' })
    expect(trendOf(12_584, 100)).toEqual({ up: true, label: '×126' })
  })

  // A fall can never pass -100%, so the cap is a one-sided rule and the sign is carried by
  // `up` rather than by the label. Asserted so a later "simplification" to a signed string
  // does not quietly reintroduce "▼ -20%".
  it('keeps the label unsigned and the direction separate', () => {
    expect(trendOf(0, 100)).toEqual({ up: false, label: '100%' })
  })
})
