import { createHash } from 'node:crypto'
import type { Sql } from 'postgres'
import type { TelegramStarTransaction } from './telegram-bot-api'
import { isTelegramStarsOrderId } from './telegram-stars-checkout'
import { TelegramCreditIdempotencyConflictError, TelegramStarsPaymentConflictError } from './telegram-credits'
import { finalizeStarsRefund } from './telegram-stars-refunds'
import type { StarsRefundEvidence } from './telegram-stars-refunds'

const pageSize = 100
const localLimit = 1000
const fingerprint = (value: string) => createHash('sha256').update(value).digest('hex')

export async function readStarsTransactionPages(page: (offset: number, limit: number) => Promise<TelegramStarTransaction[]>,
  maxPages: number) {
  const transactions: TelegramStarTransaction[] = []
  let exhausted = false
  let stable = false
  let failed = false
  let first: TelegramStarTransaction[] = []
  try {
    for (let index = 0; index < maxPages; index++) {
      const batch = await page(transactions.length, pageSize)
      if (index === 0) first = batch
      if (!batch.length) {
        exhausted = true
        break
      }
      transactions.push(...batch)
    }
    if (exhausted) stable = JSON.stringify(await page(0, pageSize)) === JSON.stringify(first)
  } catch {
    failed = true
  }
  return { transactions, exhausted, stable, failed }
}

export interface LocalStarsOrder {
  order_id: string
  telegram_id: string
  amount_xtr: number
  currency: string
  status: string
  telegram_payment_charge_id: string | null
  refund_pending_seconds?: number | null
}

export function compareStarsTransactions(transactions: TelegramStarTransaction[], orders: LocalStarsOrder[], complete: boolean) {
  const byOrder = new Map(orders.map((order) => [order.order_id, order]))
  const byCharge = new Map(orders.flatMap((order) => order.telegram_payment_charge_id
    ? [[order.telegram_payment_charge_id, order] as const] : []))
  const counts = new Map<string, number>()
  const observed = new Set<string>()
  const refunds: StarsRefundEvidence[] = []
  const issues: { reason: string; fingerprint: string; orderId?: string }[] = []
  const direction = (item: TelegramStarTransaction) => item.source && !item.receiver ? 'incoming'
    : item.receiver && !item.source ? 'outgoing' : 'unknown'
  const key = (item: TelegramStarTransaction) => `${direction(item)}:${item.id}`
  const report = (reason: string, id: string, orderId?: string) =>
    issues.push({ reason, orderId, fingerprint: fingerprint(`${reason}:${id}`) })
  for (const item of transactions) counts.set(key(item), (counts.get(key(item)) ?? 0) + 1)
  for (const item of transactions) {
    const flow = direction(item)
    const partner = flow === 'incoming' ? item.source : flow === 'outgoing' ? item.receiver : undefined
    const payload = typeof partner?.invoice_payload === 'string' && isTelegramStarsOrderId(partner.invoice_payload)
      ? partner.invoice_payload.toLowerCase() : undefined
    const order = byCharge.get(item.id) ?? (payload ? byOrder.get(payload) : undefined)
    if (flow === 'unknown' || partner?.type !== 'user' || partner.transaction_type !== 'invoice_payment') {
      report('unknown_transaction', key(item), order?.order_id)
      continue
    }
    if (!order) {
      report('telegram_transaction_without_local_order', key(item))
      continue
    }
    const id = order.order_id
    if ((partner.invoice_payload !== undefined && payload !== id) || (order.telegram_payment_charge_id && order.telegram_payment_charge_id !== item.id)) {
      report('charge_or_payload_mismatch', key(item), id)
    } else if (!Number.isSafeInteger(partner.user?.id) || String(partner.user?.id) !== order.telegram_id) {
      report('owner_mismatch', key(item), id)
    } else if (order.currency !== 'XTR' || item.amount !== order.amount_xtr || (item.nanostar_amount ?? 0) !== 0) {
      report('amount_mismatch', key(item), id)
    } else {
      observed.add(`${flow}:${id}`)
      if ((counts.get(key(item)) ?? 0) > 1) {
        report('duplicate_transaction', key(item), id)
        continue
      }
      const wasPaid = ['paid', 'refund_pending', 'refunded'].includes(order.status)
      if (flow === 'incoming' && !wasPaid) report('telegram_payment_without_local_paid', key(item), id)
      if (flow === 'outgoing' && order.status !== 'refunded') {
        report('telegram_refund_without_local_refunded', key(item), id)
        if (wasPaid && order.telegram_payment_charge_id === item.id) {
          refunds.push({ orderId: id, telegramId: order.telegram_id, amount: order.amount_xtr, currency: 'XTR', chargeId: item.id })
        }
      }
    }
  }
  for (const order of orders) {
    if (order.status === 'refund_pending') {
      const reason = (order.refund_pending_seconds ?? 0) >= 900 ? 'stalled_refund_pending' : 'refund_pending'
      report(reason, order.order_id, order.order_id)
    }
    if (complete && ['paid', 'refund_pending', 'refunded'].includes(order.status)
      && !observed.has(`incoming:${order.order_id}`)) report('local_payment_without_telegram_confirmation', order.order_id, order.order_id)
    if (complete && order.status === 'refunded' && !observed.has(`outgoing:${order.order_id}`)) {
      report('local_refund_without_telegram_confirmation', order.order_id, order.order_id)
    }
  }
  return { issues: [...new Map(issues.map((issue) => [issue.fingerprint, issue])).values()], refunds }
}

export async function reconcileStars(sql: Sql, ledger: Awaited<ReturnType<typeof readStarsTransactionPages>>, apply: boolean) {
  const charges = [...new Set(ledger.transactions.map((item) => item.id))]
  const orderIds = [...new Set(ledger.transactions.flatMap(({ source, receiver }) =>
    [source?.invoice_payload, receiver?.invoice_payload].filter((value): value is string => typeof value === 'string' && isTelegramStarsOrderId(value))))]
  const orders = await sql<LocalStarsOrder[]>`
    SELECT order_id, telegram_id, amount_xtr, currency, status, telegram_payment_charge_id,
      CASE WHEN status = 'refund_pending' THEN EXTRACT(EPOCH FROM (clock_timestamp() - COALESCE(
        (SELECT max(a.updated_at) FROM telegram_stars_refund_attempts a
          WHERE a.order_id = orders.order_id AND a.status IN ('reserved', 'dispatched')), paid_at
      )))::int END AS refund_pending_seconds
    FROM telegram_stars_orders orders
    WHERE order_id IN (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify(orderIds)}::text::jsonb))
      OR telegram_payment_charge_id IN (SELECT value FROM jsonb_array_elements_text(${JSON.stringify(charges)}::text::jsonb))
      OR status IN ('paid', 'refund_pending', 'refunded')
    ORDER BY (status = 'refund_pending') DESC, created_at DESC, order_id
    LIMIT ${localLimit + 1}
  `
  const localTruncated = orders.length > localLimit
  const duplicatePageEntries = new Set(ledger.transactions.map((item) =>
    `${item.source ? 's' : ''}${item.receiver ? 'r' : ''}:${item.id}`)).size !== ledger.transactions.length
  const complete = ledger.exhausted && ledger.stable && !ledger.failed && !localTruncated && !duplicatePageEntries
  const { issues, refunds } = compareStarsTransactions(ledger.transactions, orders.slice(0, localLimit), complete)
  let finalizedRefunds = 0
  const batch = refunds.slice(0, 25)
  const completed = new Set<string>()
  if (apply) {
    // Positive evidence is usable in a partial scan. Absence never releases a reservation.
    for (const payment of batch) {
      try {
        if ((await finalizeStarsRefund(sql, payment)).applied) finalizedRefunds++
        completed.add(payment.orderId)
      } catch (error) {
        const reason = error instanceof TelegramStarsPaymentConflictError ? error.reason
          : error instanceof TelegramCreditIdempotencyConflictError ? 'refund_journal_conflict' : undefined
        if (!reason) throw error
        issues.push({ orderId: payment.orderId, reason, fingerprint: fingerprint(`${reason}:${payment.orderId}`) })
      }
    }
    const incidents = issues.filter((issue) => issue.reason !== 'refund_pending'
      && (issue.reason !== 'unknown_transaction' || issue.orderId !== undefined)
      && !(issue.reason === 'telegram_refund_without_local_refunded' && issue.orderId !== undefined && completed.has(issue.orderId)))
    if (incidents.length) {
      await sql`
        INSERT INTO telegram_stars_reconciliation_incidents (fingerprint, order_id, reason)
        SELECT fingerprint, "orderId", reason FROM jsonb_to_recordset(${JSON.stringify(incidents)}::text::jsonb)
          AS issue(fingerprint text, "orderId" uuid, reason text)
        ON CONFLICT (fingerprint) DO NOTHING
      `
    }
  }
  return { complete, telegramExhausted: ledger.exhausted, stableAnchor: ledger.stable, telegramReadFailed: ledger.failed,
    duplicatePageEntries, localTruncated, transactions: ledger.transactions.length, issues, finalizedRefunds,
    confirmedRefunds: refunds.length, remainingConfirmedRefunds: refunds.length - (apply ? batch.length : 0) }
}
