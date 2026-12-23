import type { ICard, ICardLayout } from '~~/shared/types'
import type { SavedReadingCard } from '~~/shared/types/saved-telegram-reading'
import { findCard } from '~~/shared/utils/localized-catalog'

export type ReadingResultCard = SavedReadingCard & { card: ICard | null }

export function resultCardsFromSelection(cards: ICard[], spread: ICardLayout | null): ReadingResultCard[] {
  return cards.map((card, index) => ({
    card,
    cardId: card.id,
    position: spread?.positions[index]?.index ?? index + 1,
    positionLabel: spread?.positions[index]?.label ?? '',
    isReversed: card.isReversed ?? null,
  }))
}

export function resultCardsFromHistory(cards: readonly SavedReadingCard[] | null): ReadingResultCard[] {
  return (cards ?? []).map((entry) => {
    const card = findCard(entry.cardId)
    return { ...entry, card: card ? { ...card, isReversed: entry.isReversed ?? undefined } : null }
  })
}
