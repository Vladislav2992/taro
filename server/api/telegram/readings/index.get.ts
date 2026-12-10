import { useDatabase } from '../../../utils/database'
import { listSavedTelegramReadings } from '../../../utils/saved-telegram-readings'
import { requireTelegramUser } from '../../../utils/telegram-auth'
import { canonicalTelegramReadingId } from '../../../utils/telegram-credits'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const { id } = requireTelegramUser(event)
  const { cursor: input } = getQuery(event)
  const cursor = canonicalTelegramReadingId(input)
  if (input !== undefined && !cursor) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid readings cursor' })
  }
  return listSavedTelegramReadings(useDatabase(), id, cursor)
})
