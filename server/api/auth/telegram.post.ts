import { logTelegramAuthConfig, validateTelegramInitData } from '../../utils/telegram-auth'
import { useDatabase } from '../../utils/database'
import { getAvailableTelegramCreditBalance } from '../../utils/telegram-credits'

export default defineEventHandler(async (event) => {
  const config = useRuntimeConfig(event)
  logTelegramAuthConfig('auth', config.telegramBotToken)
  const botToken = config.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN
  if (!botToken) {
    throw createError({ statusCode: 503, statusMessage: 'Telegram authentication is not configured' })
  }

  const body = await readBody<{ initData?: unknown }>(event)
  if (typeof body?.initData !== 'string') {
    throw createError({ statusCode: 400, statusMessage: 'initData is required' })
  }

  const user = validateTelegramInitData(body.initData, botToken)
  const sql = useDatabase()
  const params = new URLSearchParams(body.initData)
  const startParam = params.get('start_param')
  const referralCode = startParam?.match(/^ref_([A-Za-z0-9_-]{6,64})$/)?.[1]
  const result = await sql.begin(async (tx) => {
    const [inserted] = await tx<{ telegram_id: string }[]>`
      INSERT INTO telegram_users (telegram_id, free_readings_balance, referral_code)
      VALUES (${user.id}, 1, ${crypto.randomUUID().replaceAll('-', '').slice(0, 20)})
      ON CONFLICT (telegram_id) DO NOTHING
      RETURNING telegram_id
    `
    if (inserted) {
      await tx`
        INSERT INTO telegram_credit_transactions
          (telegram_id, amount, operation_type, idempotency_key)
        VALUES (${user.id}, 1, 'initial_free_credit', ${`initial:${user.id}`})
      `
      if (referralCode) {
        await tx`
          INSERT INTO telegram_referrals (referred_user_id, referrer_user_id)
          SELECT ${user.id}, referrer.telegram_id
          FROM telegram_users referrer
          WHERE referrer.referral_code = ${referralCode}
            AND referrer.telegram_id <> ${user.id}
          ON CONFLICT (referred_user_id) DO NOTHING
        `
      }
    }
    await tx`UPDATE telegram_users SET last_activity_at = NOW() WHERE telegram_id = ${user.id}`
    return getAvailableTelegramCreditBalance(tx, user.id)
  }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === '42P01'
      && error.message.includes('"telegram_stars_orders"')) {
      throw createError({ statusCode: 503, statusMessage: 'Telegram credit database migration is required' })
    }
    throw error
  })

  return {
    user,
    freeReadingsBalance: result,
  }
})
