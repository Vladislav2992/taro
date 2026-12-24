import type { Locale } from '../../shared/utils/locale'
import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'
import type { SavedReadingMetadata } from '../../shared/types/saved-telegram-reading'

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

export function canonicalTelegramReadingId(value: unknown) {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
    ? value.toLowerCase()
    : null
}

export function requireReadingId(value: string) {
  const readingId = canonicalTelegramReadingId(value)
  if (!readingId) throw new TelegramReadingIdConflictError()
  return readingId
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

interface ReadingCreditOperation extends TelegramCreditOperation {
  reading_locale: Locale | null
  idempotency_key: string
}

export async function readReadingJournal(sql: TelegramSqlExecutor, telegramId: string, readingId: string,
  checkOtherOwners = false) {
  readingId = requireReadingId(readingId)
  const operations = await sql<ReadingCreditOperation[]>`
    SELECT telegram_id, operation_type, amount, source_id, stars_order_id, compensation_skipped_at, idempotency_key, reading_locale
    FROM telegram_credit_transactions
    WHERE ((operation_type IN ('free_credit_spend', 'generation_refund') AND lower(source_id) = ${readingId})
      OR ((lower(idempotency_key) LIKE 'spend:%' OR lower(idempotency_key) LIKE 'refund:%')
        AND right(lower(idempotency_key), 36) = ${readingId}))
      AND (${checkOtherOwners} OR telegram_id = ${telegramId})
  `

  let debit: ReadingCreditOperation | undefined
  let compensation: ReadingCreditOperation | undefined
  for (const operation of operations) {
    if (operation.telegram_id !== telegramId) throw new TelegramReadingIdConflictError()
    const isDebit = operation.operation_type === 'free_credit_spend'
    if (!isDebit && operation.operation_type !== 'generation_refund') throw new TelegramCreditIdempotencyConflictError()
    const prefix = `${isDebit ? 'spend' : 'refund'}:${telegramId}:`
    if (!operation.idempotency_key.startsWith(prefix)
      || canonicalTelegramReadingId(operation.idempotency_key.slice(prefix.length)) !== readingId
      || (operation.source_id === null ? !isDebit : canonicalTelegramReadingId(operation.source_id) !== readingId)
      || operation.amount !== (isDebit ? -1 : 1)
      || (isDebit ? debit : compensation)) {
      throw new TelegramCreditIdempotencyConflictError()
    }
    if (isDebit) debit = operation
    else compensation = operation
  }
  if (compensation && (!debit || debit.stars_order_id !== compensation.stars_order_id || debit.compensation_skipped_at)) {
    throw new TelegramCreditIdempotencyConflictError()
  }
  return { debit, compensation }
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
  generationOwner?: string,
) {
  await lockTelegramCreditUser(tx, telegramId)
  const isSpend = type === 'free_credit_spend'
  if (isSpend && (amount !== -1 || starsOrderId !== null)) {
    throw new Error('A reading spends one credit and selects its source under the user lock')
  }
  if (isSpend) {
    const prefix = `spend:${telegramId}:`
    const keyId = idempotencyKey.startsWith(prefix) ? canonicalTelegramReadingId(idempotencyKey.slice(prefix.length)) : null
    if (keyId === null || (sourceId !== null && keyId !== canonicalTelegramReadingId(sourceId))) {
      throw new TelegramCreditIdempotencyConflictError()
    }
    const [reading] = await tx<{ telegram_id: string; has_result: boolean; generation_owner: string | null }[]>`
      SELECT telegram_id, (interpretation ~ '[^[:space:]]') IS TRUE
        AND (generation_state IS NULL OR generation_state = 'completed') AS has_result, generation_owner
      FROM telegram_readings WHERE reading_id = ${keyId}
    `
    if (generationOwner
      ? reading?.telegram_id !== telegramId || reading.generation_owner !== generationOwner
      : reading && (reading.telegram_id !== telegramId || !reading.has_result)) {
      throw new TelegramReadingIdConflictError()
    }
    const { debit } = await readReadingJournal(tx, telegramId, keyId, true)
    if (generationOwner && debit) throw new TelegramCreditIdempotencyConflictError()
    if (debit || reading?.has_result) {
      return { balance: await getAvailableTelegramCreditBalance(tx, telegramId), applied: false,
        starsOrderId: debit?.stars_order_id ?? null, readingLocale: debit?.reading_locale }
    }
    idempotencyKey = readingCreditKey('spend', telegramId, keyId)
    sourceId = keyId
  }
  const existing = await getTelegramCreditOperation(tx, idempotencyKey)
  if (existing) {
    assertCreditOperation(existing, telegramId, amount, type, sourceId, starsOrderId)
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
    RETURNING telegram_id, locale
  `
  if (!updated) throw new TelegramCreditBalanceError()

  // Managed attempts already store their locale on telegram_readings in this transaction.
  const readingLocale: Locale | null = isSpend && !generationOwner
    ? (updated.locale === 'pt-BR' ? 'pt-BR' : 'ru') : null
  await tx`
    INSERT INTO telegram_credit_transactions
      (telegram_id, amount, operation_type, idempotency_key, source_id, stars_order_id, reading_locale)
    VALUES (${telegramId}, ${amount}, ${type}, ${idempotencyKey}, ${sourceId}, ${starsOrderId}, ${readingLocale})
  `
  const balance = await getAvailableTelegramCreditBalance(tx, telegramId)
  return { balance, applied: true, starsOrderId, readingLocale }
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
  return sql.begin(async (tx) => {
    readingId = requireReadingId(readingId)
    await lockTelegramCreditUser(tx, telegramId)
    const state = await lockReadingGenerationState(tx, telegramId, readingId)
    if (state === 'processing' || state === 'failed') throw new TelegramReadingIdConflictError()
    return refundTelegramReadingInTransaction(tx, telegramId, readingId)
  })
}

export async function isTelegramReadingCompensated(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  const { debit, compensation } = await readReadingJournal(sql, telegramId, requireReadingId(readingId))
  return Boolean(compensation || debit?.compensation_skipped_at)
}

async function lockReadingGenerationState(tx: TransactionSql, telegramId: string, readingId: string) {
  const [reading] = await tx<{ generation_state: string | null }[]>`
    SELECT generation_state FROM telegram_readings
    WHERE reading_id = ${readingId} AND telegram_id = ${telegramId} FOR UPDATE
  `
  return reading?.generation_state
}

// A future managed attempt must pass its fenced transition to failed in this
// same transaction. A processing row is never directly compensable here.
export async function refundTelegramReadingInTransaction(tx: TransactionSql, telegramId: string, readingId: string) {
  readingId = requireReadingId(readingId)
  await lockTelegramCreditUser(tx, telegramId)
  const state = await lockReadingGenerationState(tx, telegramId, readingId)
  if (state === null || state === 'completed') return { refunded: false, completed: true }
  if (state === 'processing') throw new TelegramReadingIdConflictError()

  const { debit: spend, compensation } = await readReadingJournal(tx, telegramId, readingId)
  if (!spend) return { refunded: false, completed: false }
  if (compensation || spend.compensation_skipped_at) return { refunded: false, completed: false }

  if (spend.stars_order_id) {
    const [order] = await tx<{ status: string }[]>`
      SELECT status FROM telegram_stars_orders
      WHERE telegram_id = ${telegramId} AND order_id = ${spend.stars_order_id} FOR UPDATE
    `
    if (order?.status === 'refunded') {
      await tx`
        UPDATE telegram_credit_transactions SET compensation_skipped_at = NOW()
        WHERE idempotency_key = ${spend.idempotency_key}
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

  await applyTelegramCreditInTransaction(tx, telegramId, 1, 'generation_refund',
    readingCreditKey('refund', telegramId, readingId), readingId, spend.stars_order_id)
  return { refunded: true, completed: false }
}

export async function getCompletedTelegramReading(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  readingId = requireReadingId(readingId)
  const [reading] = await sql<{ interpretation: string }[]>`
    SELECT interpretation FROM telegram_readings
    WHERE reading_id = ${readingId} AND telegram_id = ${telegramId}
      AND interpretation IS NOT NULL
      AND (generation_state IS NULL OR generation_state = 'completed')
  `
  return reading?.interpretation
}

export async function isTelegramReadingIdOwnedByAnotherUser(sql: TelegramSqlExecutor, telegramId: string, readingId: string) {
  readingId = requireReadingId(readingId)
  const [reading] = await sql<{ telegram_id: string }[]>`
    SELECT telegram_id FROM telegram_readings WHERE reading_id = ${readingId}
  `
  return Boolean(reading && reading.telegram_id !== telegramId)
}

export async function completeTelegramReading(sql: Sql, telegramId: string, readingId: string, interpretation: string) {
  return sql.begin((tx) => completeTelegramReadingInTransaction(tx, telegramId, readingId, interpretation))
}

export async function completeTelegramReadingInTransaction(
  tx: TransactionSql, telegramId: string, readingId: string, interpretation: string, metadata?: SavedReadingMetadata,
) {
  readingId = requireReadingId(readingId)
  await lockTelegramCreditUser(tx, telegramId)
  if (await isTelegramReadingCompensated(tx, telegramId, readingId)) throw new TelegramReadingRefundedError()
  const [created] = await tx<{ telegram_id: string }[]>`
    INSERT INTO telegram_readings (reading_id, telegram_id, interpretation, generation_state, finalized_at
      ${metadata ? tx`, locale, spread_id, spread_name, cards` : tx``})
    VALUES (${readingId}, ${telegramId}, ${interpretation}, 'completed', clock_timestamp()
      ${metadata ? tx`, ${metadata.locale ?? 'ru'}, ${metadata.spreadId}, ${metadata.spreadName}, ${tx.json(metadata.cards)}` : tx``})
    ON CONFLICT (reading_id) DO NOTHING
    RETURNING telegram_id
  `
  if (!created) {
    const [existing] = await tx<{ telegram_id: string; generation_state: string | null }[]>`
      SELECT telegram_id, generation_state FROM telegram_readings WHERE reading_id = ${readingId}
    `
    if (existing?.telegram_id !== telegramId) throw new TelegramReadingIdConflictError()
    if (existing.generation_state === 'processing' || existing.generation_state === 'failed') {
      throw new TelegramReadingIdConflictError()
    }
    return { firstSuccessfulReading: false }
  }

  return rewardFirstTelegramReadingInTransaction(tx, telegramId, readingId)
}

export async function rewardFirstTelegramReadingInTransaction(tx: TransactionSql, telegramId: string, readingId: string) {
  const [first] = await tx<{ reading_id: string }[]>`
    SELECT reading_id FROM telegram_readings
    WHERE telegram_id = ${telegramId}
      AND (generation_state IS NULL OR generation_state = 'completed')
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
  readingId = requireReadingId(readingId)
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
