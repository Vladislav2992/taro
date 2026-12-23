import { findCard } from '../../shared/utils/localized-catalog'
import { findLayout } from '../../shared/data/layout-catalog'
import type { ICard } from '../../shared/types'

export function resolveReadingSelection(layoutId: unknown, selection: unknown[]) {
  const layout = findLayout(layoutId)
  if (!layout || selection.length !== layout.cardsCount) return

  const cards: ICard[] = []
  const seen = new Set<number>()
  for (const entry of selection) {
    if (!entry || typeof entry !== 'object' || !('id' in entry) || typeof entry.id !== 'number') return
    const card = findCard(entry.id)
    if (!card || seen.has(card.id)) return

    const isReversed = 'isReversed' in entry ? entry.isReversed : undefined
    if (isReversed !== undefined && typeof isReversed !== 'boolean') return

    seen.add(card.id)
    cards.push({ ...card, isReversed })
  }

  return { layout, cards }
}
