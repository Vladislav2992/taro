import { timingSafeEqual } from 'node:crypto'
import { useDatabase } from '../../../utils/database'
import { runLoggedReadingRecovery } from '../../../utils/telegram-reading-recovery'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const { telegramReadingRecoveryScheduledEnabled, telegramReadingRecoveryScheduledSecret, starsOperatorToken } = useRuntimeConfig(event)
  const secret = telegramReadingRecoveryScheduledSecret || process.env.CRON_SECRET || ''
  if (telegramReadingRecoveryScheduledEnabled !== true || secret === starsOperatorToken || !/^[A-Za-z0-9_-]{43,128}$/.test(secret)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const supplied = Buffer.from(getHeader(event, 'authorization') ?? '')
  const expected = Buffer.from(`Bearer ${secret}`)
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw createError({ statusCode: 401, statusMessage: 'Scheduler authorization required' })
  }
  try {
    return await runLoggedReadingRecovery(useDatabase(), 'scheduled', { dryRun: false })
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Recovery report could not be confirmed' })
  }
})
