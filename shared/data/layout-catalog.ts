import type { ICardLayout } from '../types'
import catalog from './layouts.json'

export const layouts: readonly ICardLayout[] = catalog

export function findLayout(id: unknown): ICardLayout | undefined {
  return layouts.find((layout) => layout.id === id)
}
