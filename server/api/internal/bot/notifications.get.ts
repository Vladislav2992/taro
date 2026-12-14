import { timingSafeEqual } from 'node:crypto'
import { createError, defineEventHandler, getHeader } from 'h3'
import { useDatabase } from '../../../utils/database'
import { getTelegramBotToken } from '../../../utils/telegram-auth'
import { miniAppLink } from '../../../utils/telegram-bot-links'
import { notificationAudience, parseNotificationIntervals, runBotNotifications } from '../../../utils/telegram-bot-notifications'

export default defineEventHandler(async (event) => {
  const secret = process.env.CRON_SECRET
  if (!secret) throw createError({ statusCode: 503, statusMessage: 'Bot cron is not configured' })
  const expected = Buffer.from(`Bearer ${secret}`)
  const actual = Buffer.from(getHeader(event, 'authorization') ?? '')
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw createError({ statusCode: 401, statusMessage: 'Unauthorized' })
  }

  const config = useRuntimeConfig(event)
  const deployment = process.env.VERCEL === '1' ? process.env.VERCEL_ENV : undefined
  const testIds = notificationAudience(config.botNotificationsEnabled, deployment, config.botNotificationTestIds)
  if (!testIds) return { enabled: false }
  const intervals = parseNotificationIntervals(config.botNotificationIntervals)
  const batchSize = Number(config.botNotificationBatchSize)
  if (!intervals || !Number.isInteger(batchSize) || batchSize < 1 || batchSize > 50 || !miniAppLink(config.botMiniAppUrl)) {
    throw createError({ statusCode: 503, statusMessage: 'Invalid bot notification configuration' })
  }
  const token = getTelegramBotToken(event)
  try {
    const result = await runBotNotifications(useDatabase(), { token, appUrl: config.botMiniAppUrl, batchSize, intervals, testIds })
    return { enabled: true, ...result }
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Bot notification processing is temporarily unavailable' })
  }
})
