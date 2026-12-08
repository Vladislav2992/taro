import { useDatabase } from '../../../../utils/database'
import { requireTelegramUser } from '../../../../utils/telegram-auth'
import { canonicalTelegramReadingId } from '../../../../utils/telegram-credits'
import { recoverTelegramReading } from '../../../../utils/telegram-reading-recovery'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const { id } = requireTelegramUser(event)
  const readingId = canonicalTelegramReadingId(getRouterParam(event, 'readingId'))
  if (!readingId) throw createError({ statusCode: 400, statusMessage: 'Invalid reading ID' })
  try {
    const outcome = await recoverTelegramReading(useDatabase(), id, readingId)
    if (outcome.status === 'processing') setResponseStatus(event, 202)
    return outcome
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Reading status could not be confirmed' })
  }
})
