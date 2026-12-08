import type { ICard, ICardLayout } from '../../shared/types'

export interface TelegramReadingDraft {
  readingId: string
  layout: ICardLayout
  cards: ICard[]
  needsCredit?: boolean
  startAttempted?: boolean
}

type DraftStorage = Pick<Storage, 'getItem' | 'setItem'>
export type TelegramReadingSelection = Pick<TelegramReadingDraft, 'layout' | 'cards'>
const draftKey = (owner: string) => `telegramReadingDraft:${owner}`
export const telegramPurchaseSelectionKey = (owner: string) => `telegramReadingPurchaseSelection:${owner}`
let pendingStart: { owner: string; readingId: string } | undefined

export function parseReadingDraftValue<T>(raw: string | null): T | null {
  try { return raw ? JSON.parse(raw) as T : null } catch { return null }
}

export function readTelegramReadingDraft(storage: DraftStorage, owner: string) {
  const draft = parseReadingDraftValue<TelegramReadingDraft>(storage.getItem(draftKey(owner)))
  return draft?.readingId && draft.layout && Array.isArray(draft.cards) ? draft : null
}

export function saveTelegramReadingDraft(storage: DraftStorage, owner: string, draft: TelegramReadingDraft) {
  storage.setItem(draftKey(owner), JSON.stringify(draft))
}

export function prepareTelegramReading(storage: DraftStorage, owner: string, selection: TelegramReadingSelection) {
  const draft = { ...selection, readingId: crypto.randomUUID() }
  saveTelegramReadingDraft(storage, owner, draft)
  pendingStart = { owner, readingId: draft.readingId }
  return draft
}

export function consumeTelegramReadingStart(owner: string, readingId: string) {
  if (pendingStart?.owner !== owner || pendingStart.readingId !== readingId) return false
  pendingStart = undefined
  return true
}
