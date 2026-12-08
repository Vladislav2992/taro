import { createError, defineEventHandler, getHeader, setResponseHeader } from 'h3'
import postgres from 'postgres'
import { createTelegramCheckoutDatabase } from '../../../utils/database'
import { runPreviewDatabaseProbe } from '../../../utils/preview-database-probe'
import { previewProbeTarget } from '../../../utils/preview-database-target'

export default defineEventHandler(async (event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const config = useRuntimeConfig(event)
  const env = process.env
  const target = previewProbeTarget(env, getHeader(event, 'authorization') ?? '', [
    config.databaseUrl, env.NUXT_DATABASE_URL, env.DATABASE_URL,
    env.DATABASE_URL_POOLED, env.DATABASE_URL_UNPOOLED, env.POSTGRES_URL,
  ])
  if (target.status !== 200) {
    const messages = { 404: 'Not found', 401: 'Unauthorized', 503: 'Diagnostic target unavailable' }
    throw createError({ statusCode: target.status, statusMessage: messages[target.status] })
  }
  if ([config.starsOperatorToken, config.telegramReadingRecoveryScheduledSecret, env.CRON_SECRET]
    .includes(env.TARO_PREVIEW_PG_DIAGNOSTICS_TOKEN)) {
    throw createError({ statusCode: 503, statusMessage: 'Diagnostic target unavailable' })
  }

  const report = await runPreviewDatabaseProbe(
    () => postgres(target.url, { ssl: 'verify-full', max: 1, prepare: false, connect_timeout: 10 }),
    () => createTelegramCheckoutDatabase(target.url, 'verify-full'),
  )
  const region = env.VERCEL_REGION ?? ''
  return { ...report, region: /^[a-z]{3}[0-9]$/.test(region) ? region : null }
})
