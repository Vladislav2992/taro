import type { ICard, ICardLayout } from '~~/shared/types'
import { generateDeepSeekInterpretation } from '~~/server/utils/deepseek'
import { isDevReadingEnabled } from '~~/server/utils/dev-reading'

export default defineEventHandler(async (event) => {
  if (!isDevReadingEnabled(useRuntimeConfig(event).enableDevReading)) {
    throw createError({ statusCode: 403, statusMessage: 'Browser generation is disabled' })
  }

  const body = await readBody<{
    cards:ICard[],
    layout: ICardLayout,
    question: string
  }>(event)

  if (!Array.isArray(body?.cards) || !body.cards.length || !body.layout) {
    throw createError({ statusCode: 400, statusMessage: 'A spread and selected cards are required' })
  }

  try {
    const interpretation = await generateDeepSeekInterpretation(
      body.cards,
      body.layout,
      body.question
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
