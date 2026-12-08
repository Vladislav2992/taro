import { timingSafeEqual } from 'node:crypto'
import { useDatabase } from '../../../utils/database'
import { runLoggedReadingRecovery } from '../../../utils/telegram-reading-recovery'
import { isResilienceBuild, resilienceSettings, resilienceTrace } from '../../../utils/vercel-resilience'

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
  const resilience = isResilienceBuild ? resilienceSettings() : undefined
  if (resilience && (!resilience.scheduler || resilience.stage === 'after_success_commit')) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const trace = resilience && resilienceTrace(resilience.readingId, 'scheduled_recovery')
  try {
    const db = useDatabase()
    if (!resilience || !trace) return await runLoggedReadingRecovery(db, 'scheduled', { dryRun: false })
    const sql = await trace.database(db)
    const [owned] = await sql`SELECT 1 FROM telegram_readings
      WHERE reading_id = ${resilience.readingId} AND telegram_id = ${resilience.telegramId}`
    if (!owned) {
      trace.log('recovery_result', { status: 'not_found' })
      return { recovered: 0 }
    }
    const report = await runLoggedReadingRecovery(sql, 'scheduled', { dryRun: false, readingId: resilience.readingId, limit: 1 })
    trace.log('recovery_result', { recovered: report.recovered, failed: report.failed, alreadyFinalized: report.alreadyFinalized })
    return report
  } catch {
    trace?.log('recovery_result', { status: 'unconfirmed' })
    throw createError({ statusCode: 503, statusMessage: 'Recovery report could not be confirmed' })
  }
})
