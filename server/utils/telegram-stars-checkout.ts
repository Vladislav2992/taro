import { createError } from 'h3'
import type { Sql } from 'postgres'

export interface TelegramStarsCheckout {
  id: string
  telegramId: string
  orderId: string
  currency: string
  amount: number
}

export function isTelegramStarsOrderId(value: string) {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(value)
}

async function checkoutQuery<T>(query: PromiseLike<T>, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const rows = await query
  signal?.throwIfAborted()
  return rows
}

export async function approveTelegramStarsCheckout(sql: Sql, checkout: TelegramStarsCheckout, signal?: AbortSignal,
  timing?: (stage: 'acquire_and_begin' | 'sql_and_commit', durationMs: number) => void) {
  const { id, telegramId, orderId, currency, amount } = checkout
  if (!isTelegramStarsOrderId(orderId) || currency !== 'XTR') return false
  signal?.throwIfAborted()

  const started = performance.now()
  let entered: number | undefined
  try {
    return await sql.begin(async (tx) => {
      entered = performance.now()
      timing?.('acquire_and_begin', entered - started)
      await checkoutQuery(tx`
        SELECT set_config('statement_timeout', '1800ms', true),
          set_config('lock_timeout', '900ms', true), set_config('idle_in_transaction_session_timeout', '4s', true)
      `, signal)
      // Lock, recheck TTL and write in one round trip. An UPDATE predicate alone can check the
      // clock before waiting on a locker that does not change the row version.
      const [approved] = await checkoutQuery(tx`
        WITH candidate AS MATERIALIZED (
          SELECT order_id, expires_at FROM telegram_stars_orders
          WHERE order_id = ${orderId} AND telegram_id = ${telegramId}
            AND currency = ${currency} AND amount_xtr = ${amount}
            AND status = 'pending' AND telegram_payment_charge_id IS NULL
            AND expires_at > clock_timestamp()
          FOR UPDATE
        )
        UPDATE telegram_stars_orders AS orders
        SET status = 'checkout_approved', pre_checkout_query_id = ${id}
        FROM candidate
        WHERE orders.order_id = candidate.order_id AND candidate.expires_at > clock_timestamp()
        RETURNING orders.order_id
      `, signal)
      if (approved) return true
      // At READ COMMITTED a new statement can see a concurrent winner that just committed.
      const [replay] = await checkoutQuery(tx`
        SELECT 1 FROM telegram_stars_orders
        WHERE order_id = ${orderId} AND telegram_id = ${telegramId}
          AND currency = ${currency} AND amount_xtr = ${amount}
          AND status = 'checkout_approved' AND pre_checkout_query_id = ${id}
          AND telegram_payment_charge_id IS NULL
      `, signal)
      return Boolean(replay)
    })
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'constraint_name' in error
      && error.constraint_name === 'telegram_stars_orders_pre_checkout_query_id_key') return false
    throw error
  } finally {
    if (entered === undefined) timing?.('acquire_and_begin', performance.now() - started)
    else timing?.('sql_and_commit', performance.now() - entered)
  }
}

let checkoutInFlight = false

export async function runTelegramCheckoutWithBudget(approve: (signal: AbortSignal) => Promise<boolean>) {
  if (checkoutInFlight) {
    throw createError({ statusCode: 503, statusMessage: 'Telegram checkout is busy' })
  }
  checkoutInFlight = true
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const operation = Promise.resolve().then(() => approve(controller.signal)).finally(() => {
    checkoutInFlight = false
  })
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      const error = createError({ statusCode: 503, statusMessage: 'Telegram checkout database deadline exceeded' })
      controller.abort(error)
      reject(error)
    }, 4_000)
  })
  try {
    return await Promise.race([operation, deadline])
  } finally {
    clearTimeout(timer)
  }
}
