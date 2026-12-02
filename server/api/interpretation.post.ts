import type { ICard, ICardLayout } from '~~/shared/types'
import { generateDeepSeekInterpretation } from '~~/server/utils/deepseek'

export default defineEventHandler(async (event) => {
  const body = await readBody<{
    cards:ICard[],
    layout: ICardLayout,
    question: string
  }>(event)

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
