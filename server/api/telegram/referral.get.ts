import { requireTelegramUser } from '../../utils/telegram-auth'
import { useDatabase } from '../../utils/database'

export default defineEventHandler(async (event) => {
  const user = requireTelegramUser(event)
  const sql = useDatabase()
  await sql`UPDATE telegram_users SET last_activity_at = NOW() WHERE telegram_id = ${user.id}`
  const [row] = await sql<{ referral_code: string; invited_count: number; rewarded_count: number }[]>`
    SELECT u.referral_code,
      COUNT(r.referred_user_id)::int AS invited_count,
      COUNT(r.referred_user_id) FILTER (WHERE r.reward_granted_at IS NOT NULL)::int AS rewarded_count
    FROM telegram_users u
    LEFT JOIN telegram_referrals r ON r.referrer_user_id = u.telegram_id
    WHERE u.telegram_id = ${user.id}
    GROUP BY u.telegram_id, u.referral_code
  `
  const config = useRuntimeConfig(event)
  const botUsername = config.telegramBotUsername || process.env.TELEGRAM_BOT_USERNAME
  if (!botUsername) throw createError({ statusCode: 503, statusMessage: 'Telegram bot username is not configured' })
  if (!row) throw createError({ statusCode: 404, statusMessage: 'Telegram user is not registered' })
  return {
    referralLink: `https://t.me/${String(botUsername).replace(/^@/, '')}?startapp=ref_${row.referral_code}`,
    invitedCount: row.invited_count,
    rewardedCount: row.rewarded_count,
  }
})
