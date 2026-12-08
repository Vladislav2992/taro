import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'
import { applyTelegramCreditInTransaction, getAvailableTelegramCreditBalance, lockTelegramCreditUser, TelegramStarsPaymentConflictError } from './telegram-credits'

export interface StarsRefundEvidence {
  orderId: string
  telegramId: string
  amount: number
  currency: string
  chargeId: string
}

type RefundOrder = {
  telegram_id: string
  status: string
  credits: number
  remaining_credits: number
  amount_xtr: number
  currency: string
  telegram_payment_charge_id: string | null
}
type Attempt = { attempt_id: string; status: 'reserved' | 'dispatched' }
export type RefundApiOutcome = 'confirmed' | 'rejected' | 'unknown'

async function lockOrder(tx: TransactionSql, orderId: string) {
  const [owner] = await tx<{ telegram_id: string }[]>`
    SELECT telegram_id FROM telegram_stars_orders WHERE order_id = ${orderId}
  `
  if (!owner) return undefined
  await lockTelegramCreditUser(tx, owner.telegram_id)
  const [order] = await tx<RefundOrder[]>`
    SELECT telegram_id, status, credits, remaining_credits, amount_xtr, currency, telegram_payment_charge_id
    FROM telegram_stars_orders WHERE order_id = ${orderId} AND telegram_id = ${owner.telegram_id} FOR UPDATE
  `
  return order
}

function evidenceFor(orderId: string, order: RefundOrder): StarsRefundEvidence {
  return { orderId, telegramId: order.telegram_id, amount: order.amount_xtr,
    currency: order.currency, chargeId: order.telegram_payment_charge_id! }
}

function conflict(reason: string): never {
  throw new TelegramStarsPaymentConflictError('Stars refund evidence conflicts with the order', reason)
}

export async function finalizeStarsRefund(sql: Sql, evidence: StarsRefundEvidence) {
  const orderId = evidence.orderId.toLowerCase()
  return sql.begin(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (!order) return conflict('refund_order_not_found')
    if (order.telegram_id !== evidence.telegramId) return conflict('refund_owner_mismatch')
    if (order.amount_xtr !== evidence.amount || order.currency !== 'XTR' || evidence.currency !== 'XTR') {
      return conflict('refund_amount_or_currency_mismatch')
    }
    if (!order.telegram_payment_charge_id || order.telegram_payment_charge_id !== evidence.chargeId) {
      return conflict('refund_charge_mismatch')
    }
    if (order.status === 'refunded') return { applied: false }
    if (order.status !== 'paid' && order.status !== 'refund_pending') return conflict('refund_order_not_paid')
    await tx`
      UPDATE telegram_stars_orders SET status = 'refunded', remaining_credits = 0, refunded_at = clock_timestamp()
      WHERE order_id = ${orderId}
    `
    const debit = await applyTelegramCreditInTransaction(tx, evidence.telegramId,
      0 - order.remaining_credits, 'stars_refund', `stars:refund:${orderId}`, orderId, orderId)
    if (!debit.applied) return conflict('refund_journal_already_exists')
    const completed = await tx`
      UPDATE telegram_stars_refund_attempts SET status = 'completed', updated_at = NOW()
      WHERE order_id = ${orderId} AND status IN ('reserved', 'dispatched')
      RETURNING attempt_id
    `
    if (!completed.length) {
      await tx`
        INSERT INTO telegram_stars_refund_attempts (attempt_id, order_id, operator_label, status)
        VALUES (${randomUUID()}, ${orderId}, 'telegram_evidence', 'completed')
      `
    }
    return { applied: true }
  })
}

export async function requestStarsRefund(sql: Sql, orderId: string, operator: string, execute: boolean,
  refund: (evidence: StarsRefundEvidence) => Promise<RefundApiOutcome>, requestId: string = randomUUID()) {
  const reservation = await sql.begin(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (!order) return { status: 'not_found' } as const
    if (order.status === 'refunded') return { status: 'refunded' } as const
    if (!order.telegram_payment_charge_id) return { status: 'ineligible' } as const
    if (execute) {
      const [previous] = await tx<{ order_id: string; status: string }[]>`
        SELECT order_id, status FROM telegram_stars_refund_attempts WHERE attempt_id = ${requestId}
      `
      if (previous?.order_id !== undefined && previous.order_id !== orderId) return { status: 'request_conflict' } as const
      if (previous?.status === 'rejected') return { status: 'rejected' } as const
    }
    if (order.status === 'refund_pending') {
      const [active] = await tx<Attempt[]>`
        SELECT attempt_id, status FROM telegram_stars_refund_attempts
        WHERE order_id = ${orderId} AND status IN ('reserved', 'dispatched')
      `
      if (active?.status === 'reserved' && execute && active.attempt_id === requestId) {
        return { status: 'reserved', attemptId: active.attempt_id, evidence: evidenceFor(orderId, order) } as const
      }
      return { status: 'refund_pending', attemptId: active?.attempt_id, attemptState: active?.status } as const
    }
    if (order.status !== 'paid' || order.remaining_credits !== order.credits) return { status: 'ineligible' } as const
    const [unsettled] = await tx`
      SELECT 1 FROM telegram_credit_transactions debit
      WHERE debit.stars_order_id = ${orderId} AND debit.operation_type = 'free_credit_spend'
        AND debit.compensation_skipped_at IS NULL
        AND (
          EXISTS (SELECT 1 FROM telegram_credit_transactions other
            WHERE other.telegram_id = debit.telegram_id AND other.operation_type = 'free_credit_spend'
              AND other.id <> debit.id AND lower(other.source_id) = lower(debit.source_id))
          OR (
            NOT EXISTS (SELECT 1 FROM telegram_readings r
              WHERE r.telegram_id = debit.telegram_id AND r.reading_id::text = lower(debit.source_id)
                AND (r.generation_state IS NULL OR r.generation_state = 'completed'))
            AND NOT EXISTS (SELECT 1 FROM telegram_credit_transactions compensation
              WHERE compensation.telegram_id = debit.telegram_id AND compensation.stars_order_id = debit.stars_order_id
                AND compensation.operation_type = 'generation_refund'
                AND lower(compensation.source_id) = lower(debit.source_id))
          )
        )
      LIMIT 1
    `
    if (unsettled) return { status: 'ineligible' } as const
    // Do not send a refund if the existing wallet cannot account for its allocations.
    await getAvailableTelegramCreditBalance(tx, order.telegram_id)
    if (!execute) return { status: 'eligible', amountXtr: order.amount_xtr, credits: order.credits } as const
    const attemptId = requestId
    await tx`UPDATE telegram_stars_orders SET status = 'refund_pending' WHERE order_id = ${orderId}`
    await tx`
      INSERT INTO telegram_stars_refund_attempts (attempt_id, order_id, operator_label, status)
      VALUES (${attemptId}, ${orderId}, ${operator}, 'reserved')
    `
    return { status: 'reserved', attemptId, evidence: evidenceFor(orderId, order) } as const
  })
  if (reservation.status !== 'reserved') return reservation
  const { attemptId, evidence } = reservation
  const claimed = await sql`
    UPDATE telegram_stars_refund_attempts SET status = 'dispatched', operator_label = ${operator}, updated_at = NOW()
    WHERE attempt_id = ${attemptId} AND status = 'reserved' RETURNING attempt_id
  `
  if (!claimed.length) return { status: 'refund_pending' }
  const outcome = await refund(evidence).catch(() => 'unknown' as const)
  if (outcome === 'confirmed') {
    await finalizeStarsRefund(sql, evidence)
    return { status: 'refunded' }
  }
  return sql.begin(async (tx) => {
    const order = await lockOrder(tx, orderId)
    if (order?.status === 'refunded') return { status: 'refunded' }
    const changed = await tx`
      UPDATE telegram_stars_refund_attempts SET
        status = ${outcome === 'rejected' ? 'rejected' : 'dispatched'},
        reason = ${outcome === 'rejected' ? 'telegram_auth_rejected' : 'outcome_unknown'}, updated_at = NOW()
      WHERE attempt_id = ${attemptId} AND status = 'dispatched' RETURNING attempt_id
    `
    if (changed.length && outcome === 'rejected') {
      await tx`UPDATE telegram_stars_orders SET status = 'paid' WHERE order_id = ${orderId} AND status = 'refund_pending'`
      return { status: 'rejected' }
    }
    return { status: 'refund_pending' }
  })
}
