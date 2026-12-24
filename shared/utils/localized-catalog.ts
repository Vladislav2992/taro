import type { ICard, ICardLayout } from '../types'
import type { Locale } from './locale'
import cards from '../data/cards.json'
import layouts from '../data/layouts.json'

const folders: Record<Locale, string> = { ru: 'ru', 'pt-BR': 'pt' }
const cardsById = new Map(cards.map(card => [card.id, card]))
const layoutsById = new Map(layouts.map(layout => [layout.id, layout]))

function buildCard({ id, slug, suite, locales }: typeof cards[number], locale: Locale): ICard {
  return { id, slug, suite, ...locales[locale], imageUrl: `/cards/${folders[locale]}/${slug}.avif` }
}

export function localizedDeck(locale: Locale) {
  return cards.map(card => buildCard(card, locale))
}

export function findCard(id: number, locale: Locale = 'ru') {
  const card = cardsById.get(id)
  return card && buildCard(card, locale)
}

// Drafts may still contain the original image URL and no slug.
export function localCard(card: ICard, locale: Locale): ICard {
  const current = findCard(card.id, locale)
  return current ? { ...card, ...current } : card
}

function buildLayout({ locales, positions, ...layout }: typeof layouts[number], locale: Locale): ICardLayout {
  return {
    ...layout,
    ...locales[locale],
    positions: positions.map(({ labels, ...position }) => ({ ...position, label: labels[locale] })),
  }
}

export function localizedLayouts(locale: Locale) {
  return layouts.map(layout => buildLayout(layout, locale))
}

export function localLayout(layout: ICardLayout, locale: Locale): ICardLayout {
  const current = layoutsById.get(layout.id)
  return current ? buildLayout(current, locale) : layout
}
