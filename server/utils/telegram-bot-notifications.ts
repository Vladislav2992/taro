import type { Sql } from 'postgres'
import { miniAppLink } from './telegram-bot-links'
import { sendBotMessage } from './telegram-bot-retention-api'
import pt from './notifications.pt-BR.json'
import library from './telegram-bot-notification-templates.json'

type History = { template_id: string; category: string; cycle: number }

export function chooseNotification(history: History[], templates = library) {
  const active = templates.filter(item => item.enabled && item.locale === 'ru')
  const last = history[0]
  let cycle = last?.cycle ?? 1
  const used = new Set(history.filter(item => item.cycle === cycle).map(item => item.template_id))
  let available = active.filter(item => !used.has(item.id))
  if (!available.length) {
    cycle++
    available = active.filter(item => item.id !== last?.template_id)
  }
  const template = available.find(item => item.category !== last?.category) ?? available[0]
  return template ? { template, cycle } : null
}

export function parseNotificationIntervals(value: string) {
  const match = /^(\d+):(\d+),(\d+):(\d+),(\d+):(\d+),(\d+)$/.exec(value)
  if (!match) return null
  const [min, first, middle, second, late, third, max] = match.slice(1).map(Number) as [number, number, number, number, number, number, number]
  if (!(min > 0 && min < middle && middle < late && late < max && max <= 3650
    && first > 0 && first <= second && second <= third && third <= max)) return null
  return { min, first, middle, second, late, third, max }
}

export function notificationAudience(enabled: unknown, deployment: string | undefined, allowlist: string) {
  if (String(enabled) !== 'true') return null
  const testIds = allowlist.trim()
  if (testIds) return /^\d+(?:\s*,\s*\d+)*$/.test(testIds) ? testIds.split(/\s*,\s*/) : null
  return deployment === 'production' ? [] : null
}

export async function runBotNotifications(sql: Sql, options: {
  token: string
  appUrl: string
  batchSize: number
  testIds: string[]
  intervals: NonNullable<ReturnType<typeof parseNotificationIntervals>>
  request?: typeof fetch
}) {
  const deadline = performance.now() + 20_000
  const [claim] = await sql`
    INSERT INTO telegram_bot_cron (singleton, last_run_day)
    VALUES (true, (now() AT TIME ZONE 'UTC')::date)
    ON CONFLICT (singleton) DO UPDATE SET last_run_day = EXCLUDED.last_run_day, last_run_at = EXCLUDED.last_run_at
    WHERE telegram_bot_cron.last_run_day < EXCLUDED.last_run_day AND telegram_bot_cron.retry_at <= now()
      AND telegram_bot_cron.last_run_at <= now() - interval '1 minute'
    RETURNING singleton
  `
  if (!claim) return { claimed: false, attempted: 0, sent: 0 }

  // Seconds keep the periods exactly 24 hours across DB session time zones.
  const { min, first, middle, second, late, third, max } = options.intervals
  const day = 86_400
  const activity = sql`COALESCE(u.last_activity_at, c.first_started_at)`
  const eligible = sql`
    c.consent AND c.reachable
    AND ${activity} <= now() - make_interval(secs => ${min * day}::int)
    AND ${activity} > now() - make_interval(secs => ${max * day}::int)
    AND GREATEST(c.last_attempt_at, c.last_notification_at, '-infinity'::timestamptz) <= now() - make_interval(secs =>
      CASE WHEN ${activity} <= now() - make_interval(secs => ${late * day}::int) THEN ${third * day}::int
           WHEN ${activity} <= now() - make_interval(secs => ${middle * day}::int) THEN ${second * day}::int
           ELSE ${first * day}::int END)
  `
  const recipients = await sql<{ telegram_id: string }[]>`
    SELECT c.telegram_id
    FROM telegram_bot_contacts c LEFT JOIN telegram_users u USING (telegram_id)
    WHERE ${eligible} AND (${options.testIds.length === 0} OR c.telegram_id = ANY(${options.testIds}::text[]))
    ORDER BY COALESCE(c.last_attempt_at, '-infinity'::timestamptz), c.telegram_id
    LIMIT ${options.batchSize}
  `
  let attempted = 0
  let sent = 0
  for (const { telegram_id: userId } of recipients) {
    if (performance.now() > deadline - 3_500) break
    const history = await sql<History[]>`
      SELECT template_id, category, cycle FROM telegram_bot_notifications
      WHERE telegram_id = ${userId} AND status IN ('sent', 'unknown', 'dispatching')
        AND cycle = (
          SELECT cycle FROM telegram_bot_notifications WHERE telegram_id = ${userId}
            AND status IN ('sent', 'unknown', 'dispatching')
          ORDER BY cycle DESC, created_at DESC LIMIT 1
        )
      ORDER BY created_at DESC
    `
    const chosen = chooseNotification(history)
    if (!chosen) break
    const { template, cycle } = chosen
    const id = crypto.randomUUID()
    const url = miniAppLink(options.appUrl, id)
    if (!url) break
    await sql`
      INSERT INTO telegram_bot_notifications (id, telegram_id, template_id, category, cycle, status)
      VALUES (${id}, ${userId}, ${template.id}, ${template.category}, ${cycle}, 'reserved')
    `
    const contact = await sql.begin(async (tx) => {
      const [ready] = await tx<{ locale: string; chat_id: string; reachability_version: string }[]>`
        SELECT c.chat_id, c.reachability_version, COALESCE(u.locale, c.locale, 'ru') AS locale
        FROM telegram_bot_contacts c LEFT JOIN telegram_users u USING (telegram_id)
        WHERE c.telegram_id = ${userId} AND ${eligible}
        FOR UPDATE OF c
      `
      if (!ready || performance.now() > deadline - 3_500) {
        await tx`UPDATE telegram_bot_notifications SET status = 'skipped', finished_at = now() WHERE id = ${id}`
        return
      }
      await tx`UPDATE telegram_bot_contacts SET last_attempt_at = now() WHERE telegram_id = ${userId}`
      await tx`UPDATE telegram_bot_notifications SET status = 'dispatching', locale = ${ready.locale} WHERE id = ${id}`
      return ready
    })
    if (!contact) continue
    if (performance.now() > deadline - 3_000) {
      await sql`UPDATE telegram_bot_notifications SET status = 'skipped', finished_at = now() WHERE id = ${id}`
      break
    }

    const copy = contact.locale === 'pt-BR' ? pt[template.id as keyof typeof pt] : template
    attempted++
    const result = await sendBotMessage(options.token, contact.chat_id, copy.text,
      [[{ text: copy.buttonText, url }]], true, options.request)
    await sql.begin(async (tx) => {
      await tx`
        UPDATE telegram_bot_notifications SET status = ${result.status}, finished_at = now(),
          sent_at = CASE WHEN ${result.status} = 'sent' THEN now() END,
          telegram_message_id = ${result.status === 'sent' ? result.messageId : null},
          error_code = ${result.status === 'sent' ? null : result.code}
        WHERE id = ${id}
      `
      if (result.status === 'sent') {
        await tx`UPDATE telegram_bot_contacts SET last_notification_at = now() WHERE telegram_id = ${userId}`
      } else if (result.status === 'failed' && result.retryAfter) {
        await tx`UPDATE telegram_bot_cron SET retry_at = now() + make_interval(secs => ${result.retryAfter}::double precision) WHERE singleton`
      } else if (result.status === 'failed' && result.blocked) {
        await tx`
          UPDATE telegram_bot_contacts SET reachable = false, reachability_changed_at = date_trunc('second', now()),
            reachability_version = reachability_version + 1
          WHERE telegram_id = ${userId} AND reachability_version = ${contact.reachability_version}
        `
      }
    })
    if (result.status === 'sent') sent++
    if (result.status === 'failed' && result.retryAfter) break
  }
  return { claimed: true, attempted, sent }
}
