// Renders share cards in a process of its own, one line of progress per card.
//
// For `og-card-hang.test.ts`: the fault it guards is an endless SYNCHRONOUS loop inside the layout
// engine, which no timer in the same process can interrupt, so the cards are drawn here and the
// test watches the lines from outside.
import { renderOgCard, type OgCard } from '@/render/og-card'

const cards: unknown = JSON.parse(process.argv[2] ?? '[]')
if (!Array.isArray(cards)) throw new Error('expected a JSON array of cards')

for (const [i, card] of cards.entries()) {
  console.log(`start ${i}`)
  const png = await renderOgCard(card as OgCard)
  console.log(`done ${i} ${png.length}`)
}
