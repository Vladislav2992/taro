import type { Sql } from 'postgres'

export async function recordBotNotificationClick(sql: Sql, telegramId: string, startParam: string | null) {
  const id = startParam?.match(/^ntf_([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/)?.[1]
  if (!id) return
  await sql`
    UPDATE telegram_bot_notifications SET clicked_at = now()
    WHERE id = ${id} AND telegram_id = ${telegramId} AND clicked_at IS NULL
      AND status IN ('sent', 'dispatching', 'unknown')
  `
}
