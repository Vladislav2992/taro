import { useDatabase } from '../../../utils/database'
import { getSavedTelegramReading } from '../../../utils/saved-telegram-readings'
import { requireTelegramUser } from '../../../utils/telegram-auth'
import { canonicalTelegramReadingId } from '../../../utils/telegram-credits'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const { id } = requireTelegramUser(event)
  const readingId = canonicalTelegramReadingId(getRouterParam(event, 'readingId'))
  if (!readingId) throw createError({ statusCode: 400, statusMessage: 'Invalid reading ID' })

  const reading = await getSavedTelegramReading(useDatabase(), id, readingId)
  if (!reading) throw createError({ statusCode: 404, statusMessage: 'Reading not found' })
  return reading
})
