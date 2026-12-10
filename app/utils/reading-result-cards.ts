import type { ICard, ICardLayout } from '~~/shared/types'
import type { SavedReadingCard } from '~~/shared/types/saved-telegram-reading'
import deck from '~/stores/cards.json'

export type ReadingResultCard = SavedReadingCard & { card: ICard | null }

const deckById = new Map(deck.map((card) => [card.id, card]))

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
    const card = deckById.get(entry.cardId)
    return { ...entry, card: card ? { ...card, isReversed: entry.isReversed ?? undefined } : null }
  })
}
