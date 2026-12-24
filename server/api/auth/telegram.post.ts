import { isLocale, resolveLocale } from '../../../shared/utils/locale'
import { getTelegramBotToken, validateTelegramInitData } from '../../utils/telegram-auth'
import { useDatabase } from '../../utils/database'
import { getAvailableTelegramCreditBalance } from '../../utils/telegram-credits'
import { recordBotNotificationClick } from '../../utils/telegram-bot-attribution'

export default defineEventHandler(async (event) => {
  const botToken = getTelegramBotToken(event)

  const body = await readBody<{ initData?: unknown; browser?: unknown }>(event)
  if (typeof body?.initData !== 'string') {
    throw createError({ statusCode: 400, statusMessage: 'initData is required' })
  }

  const user = validateTelegramInitData(body.initData, botToken)
  const locale = resolveLocale(null, user.language_code, body.browser)
  const sql = useDatabase()
  const params = new URLSearchParams(body.initData)
  const startParam = params.get('start_param')
  const referralCode = startParam?.match(/^ref_([A-Za-z0-9_-]{6,64})$/)?.[1]
  const result = await sql.begin(async (tx) => {
    const [inserted] = await tx<{ telegram_id: string }[]>`
      INSERT INTO telegram_users (telegram_id, free_readings_balance, locale, referral_code)
      VALUES (${user.id}, 1, ${locale}, ${crypto.randomUUID().replaceAll('-', '').slice(0, 20)})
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
    const [profile] = await tx`UPDATE telegram_users SET last_activity_at = NOW(), locale = COALESCE(locale, ${locale})
      WHERE telegram_id = ${user.id} RETURNING locale`
    return { locale: isLocale(profile?.locale) ? profile.locale : 'ru',
      freeReadingsBalance: await getAvailableTelegramCreditBalance(tx, user.id) }
  }).catch((error: unknown) => {
    if (error instanceof Error && 'code' in error && error.code === '42P01'
      && error.message.includes('"telegram_stars_orders"')) {
      throw createError({ statusCode: 503, statusMessage: 'Telegram credit database migration is required' })
    }
    throw error
  })

  if (startParam?.startsWith('ntf_')) {
    const attribution = recordBotNotificationClick(sql, user.id, startParam).catch(() => {
      console.warn('[telegram bot] notification attribution unavailable')
    })
    if (event.waitUntil) event.waitUntil(attribution)
    else await attribution
  }

  return {
    user,
    ...result,
  }
})
