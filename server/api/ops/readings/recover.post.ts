import { useDatabase } from '../../../utils/database'
import { canonicalTelegramReadingId } from '../../../utils/telegram-credits'
import { READING_RECOVERY_MAX_BATCH, runLoggedReadingRecovery } from '../../../utils/telegram-reading-recovery'
import { requireStarsOperator } from '../../../utils/telegram-stars-operator'

export default defineEventHandler(async (event) => {
  requireStarsOperator(event)
  const body = await readBody<unknown>(event) ?? {}
  if (!body || typeof body !== 'object' || Array.isArray(body)
    || Object.keys(body).some((key) => !['execute', 'limit', 'readingId'].includes(key))) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid recovery request' })
  }
  const { execute, limit, readingId } = body as { execute?: unknown; limit?: unknown; readingId?: unknown }
  const id = readingId === undefined ? undefined : canonicalTelegramReadingId(readingId)
  if (id === null || (execute !== undefined && typeof execute !== 'boolean')
    || (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > READING_RECOVERY_MAX_BATCH))) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid recovery options' })
  }
  try {
    return await runLoggedReadingRecovery(useDatabase(), 'operator', { dryRun: execute !== true, limit, readingId: id })
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Recovery report could not be confirmed' })
  }
})
