import type { ICardLayout } from '../types'
import { localizedLayouts } from '../utils/localized-catalog'

export const layouts: readonly ICardLayout[] = localizedLayouts('ru')

export function findLayout(id: unknown): ICardLayout | undefined {
  return layouts.find((layout) => layout.id === id)
}
