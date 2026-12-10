import type { Sql } from 'postgres'
import { savedReadingsPageSize } from '../../shared/types/saved-telegram-reading'
import type { SavedTelegramReading, SavedTelegramReadingPage, SavedTelegramReadingSummary } from '../../shared/types/saved-telegram-reading'

type ReadingRow<T> = Omit<T, 'createdAt'> & { createdAt: Date }

export async function listSavedTelegramReadings(
  sql: Sql,
  telegramId: string,
  cursor: string | null,
): Promise<SavedTelegramReadingPage> {
  const rows = await sql<ReadingRow<SavedTelegramReadingSummary>[]>`
    SELECT reading_id AS "readingId", created_at AS "createdAt",
      spread_id AS "spreadId", spread_name AS "spreadName"
    FROM telegram_readings
    WHERE telegram_id = ${telegramId}
      AND interpretation ~ '[^[:space:]]'
      AND (generation_state IS NULL OR generation_state = 'completed')
      ${cursor ? sql`
        AND (created_at, reading_id) < (
          SELECT created_at, reading_id FROM telegram_readings
          WHERE reading_id = ${cursor} AND telegram_id = ${telegramId}
            AND interpretation ~ '[^[:space:]]'
            AND (generation_state IS NULL OR generation_state = 'completed')
        )
      ` : sql``}
    ORDER BY created_at DESC, reading_id DESC
    LIMIT ${savedReadingsPageSize + 1}
  `
  const items = rows.slice(0, savedReadingsPageSize).map(({ createdAt, ...row }) => ({
    ...row, createdAt: createdAt.toISOString(),
  }))
  return { items, nextCursor: rows.length > items.length ? items.at(-1)!.readingId : null }
}

export async function getSavedTelegramReading(
  sql: Sql,
  telegramId: string,
  readingId: string,
): Promise<SavedTelegramReading | null> {
  const [row] = await sql<ReadingRow<SavedTelegramReading>[]>`
    SELECT reading_id AS "readingId", created_at AS "createdAt",
      spread_id AS "spreadId", spread_name AS "spreadName", cards, interpretation
    FROM telegram_readings
    WHERE telegram_id = ${telegramId} AND reading_id = ${readingId}
      AND interpretation ~ '[^[:space:]]'
      AND (generation_state IS NULL OR generation_state = 'completed')
  `
  return row ? { ...row, createdAt: row.createdAt.toISOString() } : null
}
