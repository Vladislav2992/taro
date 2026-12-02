import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'

export type TelegramSqlExecutor = Sql | TransactionSql

export type TelegramCreditOperationType =
  | 'initial_free_credit'
  | 'referral_reward'
  | 'free_credit_spend'
  | 'generation_refund'

export class TelegramCreditBalanceError extends Error {
  constructor() {
    super('Telegram credit balance update failed')
    this.name = 'TelegramCreditBalanceError'
  }
}

export class TelegramUserNotFoundError extends Error {
  constructor() {
    super('Telegram user was not found')
    this.name = 'TelegramUserNotFoundError'
  }
}

export class TelegramReadingRefundedError extends Error {
  constructor() {
    super('Telegram reading attempt was already refunded')
    this.name = 'TelegramReadingRefundedError'
  }
}

export class TelegramReadingIdConflictError extends Error {
  constructor() {
    super('Reading ID already belongs to another Telegram user')
    this.name = 'TelegramReadingIdConflictError'
  }
}

function readingCreditKey(kind: 'spend' | 'refund', telegramId: string, readingId: string) {
  return `${kind}:${telegramId}:${readingId}`
}

export async function applyTelegramCredit(
  sql: Sql,
  telegramId: string,
  amount: number,
  type: TelegramCreditOperationType,
  idempotencyKey: string = randomUUID(),
  sourceId: string | null = null,
) {
  return sql.begin((tx) => applyTelegramCreditInTransaction(tx, telegramId, amount, type, idempotencyKey, sourceId))
}

export async function applyTelegramCreditInTransaction(
  tx: TransactionSql,
  telegramId: string,
  amount: number,
  type: TelegramCreditOperationType,
  idempotencyKey: string = randomUUID(),
  sourceId: string | null = null,
) {
  const [user] = await tx<{ telegram_id: string }[]>`
    SELECT telegram_id FROM telegram_users WHERE telegram_id = ${telegramId} FOR UPDATE
  `
  if (!user) throw new TelegramUserNotFoundError()
  const [existing] = await tx<{
    telegram_id: string
    operation_type: TelegramCreditOperationType
    free_readings_balance: number
  }[]>`
    SELECT t.telegram_id, t.operation_type, u.free_readings_balance FROM telegram_credit_transactions t
    JOIN telegram_users u USING (telegram_id)
    WHERE t.idempotency_key = ${idempotencyKey}
  `
  if (existing) {
    if (existing.telegram_id !== telegramId || existing.operation_type !== type) {
      throw new Error('Telegram credit idempotency key was reused for a different operation')
    }
    return { balance: existing.free_readings_balance, applied: false }
  }

  const [updated] = await tx<{ free_readings_balance: number }[]>`
    UPDATE telegram_users
    SET free_readings_balance = free_readings_balance + ${amount}
    WHERE telegram_id = ${telegramId}
      AND free_readings_balance + ${amount} >= 0
    RETURNING free_readings_balance
  `
  if (!updated) throw new TelegramCreditBalanceError()

  await tx`
    INSERT INTO telegram_credit_transactions
      (telegram_id, amount, operation_type, idempotency_key, source_id)
    VALUES (${telegramId}, ${amount}, ${type}, ${idempotencyKey}, ${sourceId})
  `
  return { balance: updated.free_readings_balance, applied: true }
}

export async function hasTelegramCreditOperation(sql: TelegramSqlExecutor, idempotencyKey: string) {
  const [operation] = await sql<{ id: number }[]>`
    SELECT id FROM telegram_credit_transactions WHERE idempotency_key = ${idempotencyKey}
  `
  return Boolean(operation)
}

export async function refundTelegramReading(sql: Sql, telegramId: string, readingId: string) {
  return sql.begin((tx) => refundTelegramReadingInTransaction(tx, telegramId, readingId))
}

export async function refundTelegramReadingInTransaction(tx: TransactionSql, telegramId: string, readingId: string) {
  await tx`SELECT telegram_id FROM telegram_users WHERE telegram_id = ${telegramId} FOR UPDATE`
  const [completed] = await tx<{ reading_id: string }[]>`
    SELECT reading_id FROM telegram_readings
    WHERE reading_id = ${readingId} AND telegram_id = ${telegramId}
  `
  if (completed) return { refunded: false, completed: true }

  const idempotencyKey = readingCreditKey('refund', telegramId, readingId)
  const [previousRefund] = await tx<{ id: number }[]>`
    SELECT id FROM telegram_credit_transactions WHERE idempotency_key = ${idempotencyKey}
  `
  if (previousRefund) return { refunded: false, completed: false }

  const [updated] = await tx<{ free_readings_balance: number }[]>`
    UPDATE telegram_users SET free_readings_balance = free_readings_balance + 1
    WHERE telegram_id = ${telegramId}
    RETURNING free_readings_balance
  `
  if (!updated) throw new Error('Telegram user row was not found during credit refund')
  await tx`
    INSERT INTO telegram_credit_transactions
      (telegram_id, amount, operation_type, idempotency_key, source_id)
    VALUES (${telegramId}, 1, 'generation_refund', ${idempotencyKey}, ${readingId})
  `
  return { refunded: true, completed: false }
}

export async function getCompletedTelegramReading(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  const [reading] = await sql<{ interpretation: string }[]>`
    SELECT interpretation FROM telegram_readings
    WHERE reading_id = ${readingId} AND telegram_id = ${telegramId}
      AND interpretation IS NOT NULL
  `
  return reading?.interpretation
}

export async function isTelegramReadingIdOwnedByAnotherUser(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  const [reading] = await sql<{ telegram_id: string }[]>`
    SELECT telegram_id FROM telegram_readings WHERE reading_id = ${readingId}
  `
  return Boolean(reading && reading.telegram_id !== telegramId)
}

export async function completeTelegramReading(sql: Sql, telegramId: string, readingId: string, interpretation: string) {
  return sql.begin((tx) => completeTelegramReadingInTransaction(tx, telegramId, readingId, interpretation))
}

export async function completeTelegramReadingInTransaction(tx: TransactionSql, telegramId: string, readingId: string, interpretation: string) {
  await tx`SELECT telegram_id FROM telegram_users WHERE telegram_id = ${telegramId} FOR UPDATE`
  const [refund] = await tx<{ id: number }[]>`
    SELECT id FROM telegram_credit_transactions
    WHERE telegram_id = ${telegramId}
      AND idempotency_key = ${readingCreditKey('refund', telegramId, readingId)}
  `
  if (refund) throw new TelegramReadingRefundedError()
  const [created] = await tx<{ telegram_id: string }[]>`
    INSERT INTO telegram_readings (reading_id, telegram_id, interpretation)
    VALUES (${readingId}, ${telegramId}, ${interpretation})
    ON CONFLICT (reading_id) DO NOTHING
    RETURNING telegram_id
  `
  if (!created) {
    const [existing] = await tx<{ telegram_id: string }[]>`
      SELECT telegram_id FROM telegram_readings WHERE reading_id = ${readingId}
    `
    if (existing?.telegram_id !== telegramId) throw new TelegramReadingIdConflictError()
    return { firstSuccessfulReading: false }
  }

  const [first] = await tx<{ reading_id: string }[]>`
    SELECT reading_id FROM telegram_readings
    WHERE telegram_id = ${telegramId}
    ORDER BY completion_order
    LIMIT 1
    FOR UPDATE
  `
  if (first?.reading_id !== readingId) return { firstSuccessfulReading: false }

  const [referral] = await tx<{ referrer_user_id: string }[]>`
    SELECT referrer_user_id FROM telegram_referrals
    WHERE referred_user_id = ${telegramId} AND reward_granted_at IS NULL
    FOR UPDATE
  `
  if (referral) {
    const key = `referral:${telegramId}`
    await tx`
      UPDATE telegram_users SET free_readings_balance = free_readings_balance + 1
      WHERE telegram_id = ${referral.referrer_user_id}
    `
    await tx`
      INSERT INTO telegram_credit_transactions
        (telegram_id, amount, operation_type, idempotency_key, source_id)
      VALUES (${referral.referrer_user_id}, 1, 'referral_reward', ${key}, ${telegramId})
    `
    await tx`
      UPDATE telegram_referrals SET reward_granted_at = NOW()
      WHERE referred_user_id = ${telegramId} AND reward_granted_at IS NULL
    `
  }
  return { firstSuccessfulReading: true }
}

export async function withTelegramReadingLock<T>(
  sql: Sql,
  telegramId: string,
  readingId: string,
  run: (tx: TransactionSql, signal: AbortSignal) => Promise<T>,
) {
  return sql.begin(async (tx) => {
    const lockKey = `telegram-reading:${telegramId}:${readingId}`
    const [lock] = await tx<{ acquired: boolean }[]>`
      SELECT pg_try_advisory_xact_lock(hashtextextended(${lockKey}, 0)) AS acquired
    `
    if (!lock?.acquired) return { acquired: false as const }

    const controller = new AbortController()
    let heartbeatInFlight = false
    let heartbeatTask: Promise<void> | null = null
    const heartbeatTimer = setInterval(() => {
      if (heartbeatInFlight || controller.signal.aborted) return
      heartbeatInFlight = true
      heartbeatTask = tx`SELECT 1`.then(() => {}).catch(() => {
        controller.abort(new Error('Telegram reading lock connection was lost'))
      }).finally(() => {
        heartbeatInFlight = false
      })
    }, 10_000)

    let value: T
    let callbackError: unknown
    let callbackFailed = false
    try {
      value = await run(tx, controller.signal)
    } catch (error) {
      callbackFailed = true
      callbackError = error
    } finally {
      clearInterval(heartbeatTimer)
    }
    await heartbeatTask
    if (controller.signal.aborted) throw controller.signal.reason
    if (callbackFailed) throw callbackError
    return { acquired: true as const, value: value! }
  })
}
