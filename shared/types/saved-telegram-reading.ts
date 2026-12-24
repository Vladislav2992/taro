export const savedReadingsPageSize = 10
export type SavedReadingCard = {
  cardId: number
  position: number
  positionLabel: string
  isReversed: boolean | null
}

export interface SavedReadingMetadata {
  locale?: 'ru' | 'pt-BR'
  spreadId: string
  spreadName: string
  cards: SavedReadingCard[]
}

export interface SavedTelegramReadingSummary {
  readingId: string
  createdAt: string | null
  spreadId: string | null
  spreadName: string | null
}

export interface SavedTelegramReading extends SavedTelegramReadingSummary {
  cards: SavedReadingCard[] | null
  interpretation: string
}

export interface SavedTelegramReadingPage {
  items: SavedTelegramReadingSummary[]
  nextCursor: string | null
}
