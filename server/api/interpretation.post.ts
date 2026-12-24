import { localCard, localLayout } from '../../shared/utils/localized-catalog'
import type { ICard, ICardLayout } from '~~/shared/types'
import { generateDeepSeekInterpretation } from '~~/server/utils/deepseek'
import { isDevReadingEnabled } from '~~/server/utils/dev-reading'
import { resolveReadingSelection } from '../utils/reading-catalog'

export default defineEventHandler(async (event) => {
  if (!isDevReadingEnabled(useRuntimeConfig(event).enableDevReading)) {
    throw createError({ statusCode: 403, statusMessage: 'Browser generation is disabled' })
  }

  const body = await readBody<{
    cards:ICard[],
    layout: ICardLayout,
    locale?: unknown
    question: string
  }>(event)

  if (!Array.isArray(body?.cards) || !body.cards.length || !body.layout) {
    throw createError({ statusCode: 400, statusMessage: 'A spread and selected cards are required' })
  }
  const selection = resolveReadingSelection(body.layout.id, body.cards)
  if (!selection) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid spread or card selection' })
  }

  try {
    const locale = body.locale === 'pt-BR' ? 'pt-BR' : 'ru'
    const interpretation = await generateDeepSeekInterpretation(
      selection.cards.map(card => localCard(card, locale)),
      localLayout(selection.layout, locale),
      body.question, { locale }
    )
    return interpretation
  }
  catch {
    throw createError({
      statusCode: 500,
      statusMessage: 'Failed to generate interpretation'
    })
  }
})
