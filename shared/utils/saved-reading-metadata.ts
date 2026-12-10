import type { ICard, ICardLayout } from '../types'
import type { SavedReadingMetadata } from '../types/saved-telegram-reading'

export function snapshotReadingMetadata(
  layout: ICardLayout,
  cards: readonly Pick<ICard, 'id' | 'isReversed'>[],
): SavedReadingMetadata {
  return {
    spreadId: layout.id,
    spreadName: layout.name,
    cards: cards.map((card, index) => ({
      cardId: card.id,
      position: layout.positions[index]?.index ?? index + 1,
      positionLabel: layout.positions[index]!.label,
      isReversed: card.isReversed ?? null,
    })),
  }
}
