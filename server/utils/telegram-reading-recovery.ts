import type { Sql } from 'postgres'
import { getAvailableTelegramCreditBalance, readReadingJournal, requireReadingId } from './telegram-credits'
import type { TelegramSqlExecutor } from './telegram-credits'
import { expireTelegramReadingAttempt, getTelegramReadingOutcome } from './telegram-reading-attempts'

export type ReadingCreditOutcome = 'credited' | 'reserved' | 'skipped_refunded' | 'package_refunded' | 'unconfirmed'

async function getReadingCreditOutcome(sql: TelegramSqlExecutor, telegramId: string, readingId: string): Promise<ReadingCreditOutcome> {
  const { debit, compensation } = await readReadingJournal(sql, telegramId, readingId)
  if (debit?.compensation_skipped_at) return 'skipped_refunded'
  if (!compensation) return 'unconfirmed'
  if (!compensation.stars_order_id) return 'credited'
  const [order] = await sql<{ status: string }[]>`
    SELECT status FROM telegram_stars_orders WHERE telegram_id = ${telegramId}
      AND order_id = ${compensation.stars_order_id}
  `
  if (order?.status === 'refund_pending') return 'reserved'
  if (order?.status === 'refunded') return 'package_refunded'
  return order?.status === 'paid' ? 'credited' : 'unconfirmed'
}

function failedReadingOutcome(sql: Sql, telegramId: string, readingId: string, reason: string) {
  return sql.begin(async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
    return { status: 'failed', readingState: 'refunded', reason, readingId,
      creditOutcome: await getReadingCreditOutcome(tx, telegramId, readingId),
      freeReadingsBalance: await getAvailableTelegramCreditBalance(tx, telegramId) } as const
  })
}

export async function recoverTelegramReading(sql: Sql, telegramId: string, id: string) {
  const readingId = requireReadingId(id)
  const [row] = await sql<{ owned: boolean; state: string | null; has_text: boolean; expired: boolean }[]>`
    SELECT telegram_id = ${telegramId} AS owned,
      CASE WHEN telegram_id = ${telegramId} THEN generation_state END AS state,
      (telegram_id = ${telegramId} AND interpretation IS NOT NULL AND interpretation <> '') AS has_text,
      (telegram_id = ${telegramId} AND generation_state = 'processing'
        AND lease_expires_at <= clock_timestamp()) IS TRUE AS expired
    FROM telegram_readings WHERE reading_id = ${readingId}
  `
  if (row && !row.owned) return { status: 'not_found', readingId } as const
  if (!row || (row.state === null && !row.has_text)) {
    const { debit, compensation } = await readReadingJournal(sql, telegramId, readingId)
    if (compensation || debit?.compensation_skipped_at) {
      return failedReadingOutcome(sql, telegramId, readingId, 'already_refunded')
    }
    return { status: row || debit ? 'legacy_pending' : 'not_found', readingId } as const
  }
  const outcome = row.expired
    ? await expireTelegramReadingAttempt(sql, telegramId, readingId)
    : await getTelegramReadingOutcome(sql, telegramId, readingId)
  if (outcome?.status === 'refunded') {
    return failedReadingOutcome(sql, telegramId, readingId, outcome.reason)
  }
  return outcome ?? { status: 'not_found', readingId } as const
}

export const READING_RECOVERY_MAX_BATCH = 50
const BATCH_BUDGET_MS = 8_000

async function deferRecoveryCandidate(sql: Sql, readingId: string) {
  await sql.begin(async (tx) => {
    await tx`SELECT set_config('lock_timeout', '400ms', true), set_config('statement_timeout', '1000ms', true)`
    await tx`
      UPDATE telegram_readings SET recovery_retry_at = clock_timestamp() + interval '90 seconds'
      WHERE reading_id = ${readingId} AND generation_state = 'processing'
        AND lease_expires_at <= clock_timestamp()
    `
  })
}

export async function recoverExpiredTelegramReadings(sql: Sql,
  options: { dryRun: boolean; limit?: number; readingId?: string }, budgetMs = BATCH_BUDGET_MS) {
  const started = performance.now()
  const limit = options.limit ?? READING_RECOVERY_MAX_BATCH
  if (!Number.isInteger(limit) || limit < 1 || limit > READING_RECOVERY_MAX_BATCH) throw new RangeError('Invalid recovery limit')
  const target = options.readingId === undefined ? null : requireReadingId(options.readingId)
  const report = { scanned: 0, eligible: 0, recovered: 0, alreadyFinalized: 0, skipped: 0, failed: 0,
    hasMore: false, oldestExpiredAgeSeconds: null as number | null, dryRun: options.dryRun }

  // Take an unlocked snapshot. Each candidate then uses the same fenced transaction as user recovery.
  const { rows, oldest } = await sql.begin(async (tx) => {
    await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
    await tx`SET LOCAL statement_timeout = '1000ms'`
    const [oldest] = await tx<{ age: number; deferred: boolean }[]>`
      SELECT EXTRACT(EPOCH FROM clock_timestamp() - lease_expires_at)::double precision AS age,
        EXISTS (
          SELECT 1 FROM telegram_readings
          WHERE generation_state = 'processing' AND lease_expires_at <= statement_timestamp()
            AND recovery_retry_at > statement_timestamp() AND ${target}::uuid IS NULL
        ) AS deferred
      FROM telegram_readings
      WHERE generation_state = 'processing' AND lease_expires_at <= statement_timestamp()
        AND (${target}::uuid IS NULL OR reading_id = ${target}::uuid)
      ORDER BY lease_expires_at, reading_id LIMIT 1
    `
    const rows = await tx<{ reading_id: string; telegram_id: string }[]>`
      SELECT reading_id, telegram_id
      FROM telegram_readings
      WHERE generation_state = 'processing' AND lease_expires_at <= statement_timestamp()
        AND (${target}::uuid IS NULL OR reading_id = ${target}::uuid)
        AND (${target}::uuid IS NOT NULL OR COALESCE(recovery_retry_at, lease_expires_at) <= statement_timestamp())
      ORDER BY COALESCE(recovery_retry_at, lease_expires_at), reading_id LIMIT ${limit + 1}
    `
    return { rows, oldest }
  })
  const candidates = rows.slice(0, limit)
  report.scanned = candidates.length
  report.eligible = candidates.length
  report.hasMore = rows.length > limit || Boolean(oldest?.deferred)
  report.oldestExpiredAgeSeconds = oldest ? Math.max(0, Math.floor(oldest.age)) : null
  if (target && !candidates.length) {
    const [row] = await sql<{ generation_state: string }[]>`
      SELECT generation_state FROM telegram_readings WHERE reading_id = ${target}
    `
    report.scanned = row ? 1 : 0
    if (row?.generation_state === 'completed' || row?.generation_state === 'failed') report.alreadyFinalized = 1
    else report.skipped = 1
  }
  if (!options.dryRun) {
    let examined = 0
    for (const candidate of candidates) {
      if (performance.now() - started >= budgetMs) {
        report.skipped += candidates.length - examined
        report.hasMore = true
        break
      }
      examined++
      try {
        const result = await expireTelegramReadingAttempt(sql, candidate.telegram_id, candidate.reading_id)
        if (result.status === 'refunded' && result.transitioned) report.recovered++
        else if (result.status !== 'processing') report.alreadyFinalized++
        else report.skipped++
      } catch {
        report.failed++
        report.hasMore = true
        if (performance.now() - started < budgetMs) {
          // Back off a broken row without blocking the following batch. A targeted recovery can still retry it.
          await deferRecoveryCandidate(sql, candidate.reading_id).catch(() => {})
        }
      }
    }
  }
  return report
}

export async function runLoggedReadingRecovery(sql: Sql, source: 'operator' | 'scheduled',
  options: Parameters<typeof recoverExpiredTelegramReadings>[1]) {
  const started = performance.now()
  console.info('reading_recovery_started', { source, dryRun: options.dryRun })
  try {
    const report = await recoverExpiredTelegramReadings(sql, options)
    console.info('reading_recovery_finished', { source, ...report, durationMs: Math.round(performance.now() - started) })
    return report
  } catch (error) {
    console.error('reading_recovery_failed', { source, durationMs: Math.round(performance.now() - started) })
    throw error
  }
}
