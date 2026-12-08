import { useDatabase } from '../../../../utils/database'
import { requireTelegramUser } from '../../../../utils/telegram-auth'
import { canonicalTelegramReadingId } from '../../../../utils/telegram-credits'
import { recoverTelegramReading } from '../../../../utils/telegram-reading-recovery'
import { isResilienceBuild, resilienceSettings, resilienceTrace } from '../../../../utils/vercel-resilience'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const { id } = requireTelegramUser(event)
  const readingId = canonicalTelegramReadingId(getRouterParam(event, 'readingId'))
  if (!readingId) throw createError({ statusCode: 400, statusMessage: 'Invalid reading ID' })
  const resilience = isResilienceBuild ? resilienceSettings() : undefined
  if (resilience && (resilience.telegramId !== id || resilience.readingId !== readingId)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const trace = resilience && resilienceTrace(readingId, 'user_recovery')
  try {
    const db = useDatabase()
    const outcome = await recoverTelegramReading(trace ? await trace.database(db) : db, id, readingId)
    trace?.log('recovery_result', { status: outcome.status,
      ...('creditOutcome' in outcome ? { creditOutcome: outcome.creditOutcome, reason: outcome.reason } : {}) })
    if (outcome.status === 'processing') setResponseStatus(event, 202)
    return outcome
  } catch {
    trace?.log('recovery_result', { status: 'unconfirmed' })
    throw createError({ statusCode: 503, statusMessage: 'Reading status could not be confirmed' })
  }
})
