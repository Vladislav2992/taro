import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'

export type TelegramSqlExecutor = Sql | TransactionSql

export type TelegramCreditOperationType =
  | 'initial_free_credit'
  | 'referral_reward'
  | 'free_credit_spend'
  | 'generation_refund'
  | 'stars_purchase'
  | 'stars_refund'

export class TelegramCreditBalanceError extends Error {
  constructor() {
    super('Telegram credit balance update failed')
    this.name = 'TelegramCreditBalanceError'
  }
}

export class TelegramCreditIdempotencyConflictError extends Error {
  constructor() {
    super('Telegram credit idempotency key was reused for a different operation')
    this.name = 'TelegramCreditIdempotencyConflictError'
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

export async function lockTelegramCreditUser(tx: TransactionSql, telegramId: string) {
  const [user] = await tx`SELECT telegram_id FROM telegram_users WHERE telegram_id = ${telegramId} FOR UPDATE`
  if (!user) throw new TelegramUserNotFoundError()
}

async function getTelegramCreditBalance(sql: TelegramSqlExecutor, telegramId: string) {
  const [row] = await sql<{ bonus: number; available: number }[]>`
    SELECT (u.free_readings_balance - COALESCE(o.purchased, 0))::int AS bonus,
      (u.free_readings_balance - COALESCE(o.reserved, 0))::int AS available
    FROM telegram_users u
    CROSS JOIN LATERAL (
      SELECT SUM(remaining_credits) AS purchased,
        SUM(remaining_credits) FILTER (WHERE status = 'refund_pending') AS reserved
      FROM telegram_stars_orders
      WHERE telegram_id = u.telegram_id AND status IN ('paid', 'refund_pending') AND remaining_credits > 0
    ) o
    WHERE u.telegram_id = ${telegramId}
  `
  if (!row) throw new TelegramUserNotFoundError()
  if (row.bonus < 0) throw new Error('Telegram purchased credits exceed the total balance')
  return row
}

export async function getAvailableTelegramCreditBalance(sql: TelegramSqlExecutor, telegramId: string) {
  return (await getTelegramCreditBalance(sql, telegramId)).available
}

interface TelegramCreditOperation {
  telegram_id: string
  operation_type: TelegramCreditOperationType
  amount: number
  source_id: string | null
  stars_order_id: string | null
  compensation_skipped_at: Date | null
}

async function getTelegramCreditOperation(sql: TelegramSqlExecutor, key: string) {
  const [operation] = await sql<TelegramCreditOperation[]>`
    SELECT telegram_id, operation_type, amount, source_id, stars_order_id, compensation_skipped_at
    FROM telegram_credit_transactions WHERE idempotency_key = ${key}
  `
  return operation
}

function assertCreditOperation(
  operation: TelegramCreditOperation,
  telegramId: string,
  amount: number,
  type: TelegramCreditOperationType,
  sourceId: string | null,
  starsOrderId?: string | null,
) {
  if (operation.telegram_id !== telegramId || operation.operation_type !== type
    || operation.amount !== amount || operation.source_id !== sourceId
    || (starsOrderId !== undefined && operation.stars_order_id !== starsOrderId)) {
    throw new TelegramCreditIdempotencyConflictError()
  }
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
  starsOrderId: string | null = null,
) {
  await lockTelegramCreditUser(tx, telegramId)
  const isSpend = type === 'free_credit_spend'
  if (isSpend && (amount !== -1 || starsOrderId !== null)) {
    throw new Error('A reading spends one credit and selects its source under the user lock')
  }
  const existing = await getTelegramCreditOperation(tx, idempotencyKey)
  if (existing) {
    // A retry uses the original allocation, even if the balance has since changed.
    const legacyDebit = isSpend && existing.source_id === null && existing.stars_order_id === null
      && sourceId !== null && idempotencyKey === readingCreditKey('spend', telegramId, sourceId)
    assertCreditOperation(existing, telegramId, amount, type, legacyDebit ? null : sourceId, isSpend ? undefined : starsOrderId)
    const balance = await getAvailableTelegramCreditBalance(tx, telegramId)
    return { balance, applied: false, starsOrderId: existing.stars_order_id }
  }

  if (isSpend) {
    const balance = await getTelegramCreditBalance(tx, telegramId)
    if (balance.available < 1) throw new TelegramCreditBalanceError()
    if (balance.bonus === 0) {
      const [order] = await tx<{ order_id: string }[]>`
        SELECT order_id FROM telegram_stars_orders
        WHERE telegram_id = ${telegramId} AND status = 'paid' AND remaining_credits > 0
        ORDER BY paid_at, order_id LIMIT 1 FOR UPDATE
      `
      if (!order) throw new TelegramCreditBalanceError()
      starsOrderId = order.order_id
      await tx`
        UPDATE telegram_stars_orders SET remaining_credits = remaining_credits - 1
        WHERE order_id = ${starsOrderId}
      `
    }
  }

  const [updated] = await tx`
    UPDATE telegram_users SET free_readings_balance = free_readings_balance + ${amount}
    WHERE telegram_id = ${telegramId} AND free_readings_balance + ${amount} >= 0
    RETURNING telegram_id
  `
  if (!updated) throw new TelegramCreditBalanceError()

  await tx`
    INSERT INTO telegram_credit_transactions
      (telegram_id, amount, operation_type, idempotency_key, source_id, stars_order_id)
    VALUES (${telegramId}, ${amount}, ${type}, ${idempotencyKey}, ${sourceId}, ${starsOrderId})
  `
  const balance = await getAvailableTelegramCreditBalance(tx, telegramId)
  return { balance, applied: true, starsOrderId }
}

interface ConfirmedStarsPayment {
  orderId: string
  telegramId: string
  amount: number
  currency: string
  chargeId: string
}

export class TelegramStarsPaymentConflictError extends Error {
  readonly reason: string

  constructor(message: string, reason = 'payment_conflict') {
    super(message)
    this.name = 'TelegramStarsPaymentConflictError'
    this.reason = reason
  }
}

// Call only with a verified successful payment from Telegram.
export async function confirmTelegramStarsPurchase(sql: Sql, payment: ConfirmedStarsPayment) {
  const { orderId, telegramId, amount, currency, chargeId } = payment
  if (currency !== 'XTR' || !Number.isSafeInteger(amount) || amount <= 0 || !chargeId.trim()) {
    throw new TelegramStarsPaymentConflictError('Invalid Telegram Stars payment details')
  }

  try {
    return await sql.begin(async (tx) => {
      await lockTelegramCreditUser(tx, telegramId)
      const [order] = await tx<{
        order_id: string
        credits: number
        amount_xtr: number
        currency: string
        status: string
        telegram_payment_charge_id: string | null
      }[]>`
        SELECT order_id, credits, amount_xtr, currency, status, telegram_payment_charge_id
        FROM telegram_stars_orders
        WHERE order_id = ${orderId} AND telegram_id = ${telegramId} FOR UPDATE
      `

      if (!order) {
        const [existing] = await tx`SELECT 1 FROM telegram_stars_orders WHERE order_id = ${orderId}`
        throw new TelegramStarsPaymentConflictError('Telegram Stars payment does not match the order',
          existing ? 'payer_mismatch' : 'order_not_found')
      }
      if (order.amount_xtr !== amount || order.currency !== currency) {
        throw new TelegramStarsPaymentConflictError('Telegram Stars payment does not match the order', 'terms_mismatch')
      }
      const alreadyPaid = order.telegram_payment_charge_id !== null
      if (alreadyPaid && order.telegram_payment_charge_id !== chargeId) {
        throw new TelegramStarsPaymentConflictError('The order already has a different Telegram charge ID', 'different_charge')
      }
      if (!alreadyPaid && order.status !== 'checkout_approved') {
        throw new TelegramStarsPaymentConflictError('The order has no approved checkout', 'checkout_not_approved')
      }

      const result = await applyTelegramCreditInTransaction(
        tx, telegramId, order.credits, 'stars_purchase', `stars:purchase:${order.order_id}`, order.order_id, order.order_id,
      )
      if (result.applied === alreadyPaid) {
        throw new TelegramStarsPaymentConflictError('Order and credit journal disagree about the purchase', 'journal_conflict')
      }

      if (result.applied) {
        await tx`
          UPDATE telegram_stars_orders
          SET status = 'paid', telegram_payment_charge_id = ${chargeId},
            paid_at = clock_timestamp(), remaining_credits = credits
          WHERE order_id = ${order.order_id}
        `
      }
      const availableBalance = result.applied ? await getAvailableTelegramCreditBalance(tx, telegramId) : result.balance
      return { applied: result.applied, availableBalance }
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'constraint_name' in error
      && error.constraint_name === 'telegram_stars_orders_charge_key') {
      throw new TelegramStarsPaymentConflictError('This Telegram charge ID belongs to another order', 'charge_reused')
    }
    throw error
  }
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

export async function isTelegramReadingCompensated(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  const [result] = await sql`
    SELECT 1 FROM telegram_credit_transactions
    WHERE telegram_id = ${telegramId}
      AND (idempotency_key = ${readingCreditKey('refund', telegramId, readingId)}
        OR (idempotency_key = ${readingCreditKey('spend', telegramId, readingId)} AND compensation_skipped_at IS NOT NULL))
  `
  return Boolean(result)
}

export async function refundTelegramReadingInTransaction(tx: TransactionSql, telegramId: string, readingId: string) {
  await lockTelegramCreditUser(tx, telegramId)
  const [completed] = await tx`
    SELECT reading_id FROM telegram_readings WHERE reading_id = ${readingId} AND telegram_id = ${telegramId}
  `
  if (completed) return { refunded: false, completed: true }

  const spendKey = readingCreditKey('spend', telegramId, readingId)
  const spend = await getTelegramCreditOperation(tx, spendKey)
  if (!spend) return { refunded: false, completed: false }
  // Older debits can have a null source_id. Their stable key still identifies the reading.
  assertCreditOperation(spend, telegramId, -1, 'free_credit_spend', spend.source_id === null ? null : readingId)

  const refundKey = readingCreditKey('refund', telegramId, readingId)
  const previousRefund = await getTelegramCreditOperation(tx, refundKey)
  if (previousRefund) {
    assertCreditOperation(previousRefund, telegramId, 1, 'generation_refund', readingId, spend.stars_order_id)
    return { refunded: false, completed: false }
  }
  if (spend.compensation_skipped_at) return { refunded: false, completed: false }

  if (spend.stars_order_id) {
    const [order] = await tx<{ status: string }[]>`
      SELECT status FROM telegram_stars_orders
      WHERE telegram_id = ${telegramId} AND order_id = ${spend.stars_order_id} FOR UPDATE
    `
    if (order?.status === 'refunded') {
      await tx`
        UPDATE telegram_credit_transactions SET compensation_skipped_at = NOW()
        WHERE idempotency_key = ${spendKey}
      `
      return { refunded: false, completed: false }
    }
    if (order?.status !== 'paid' && order?.status !== 'refund_pending') {
      throw new Error('Telegram reading debit refers to an unconfirmed Stars order')
    }
    // A refund_pending order keeps the compensated credit reserved.
    await tx`
      UPDATE telegram_stars_orders SET remaining_credits = remaining_credits + 1
      WHERE order_id = ${spend.stars_order_id}
    `
  }

  await applyTelegramCreditInTransaction(tx, telegramId, 1, 'generation_refund', refundKey, readingId, spend.stars_order_id)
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
  if (await isTelegramReadingCompensated(tx, telegramId, readingId)) throw new TelegramReadingRefundedError()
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
