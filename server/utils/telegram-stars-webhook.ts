import { timingSafeEqual } from 'node:crypto'
import { createError } from 'h3'
import type { Sql } from 'postgres'
import { TelegramCreditIdempotencyConflictError, TelegramStarsPaymentConflictError, TelegramUserNotFoundError } from './telegram-credits'
import { isTelegramStarsOrderId } from './telegram-stars-checkout'
import type { TelegramStarsCheckout } from './telegram-stars-checkout'

export const TELEGRAM_UPDATE_MAX_BYTES = 256 * 1024
const secretPattern = /^[A-Za-z0-9_-]{1,256}$/

export function verifyTelegramWebhookSecret(configured: unknown, supplied: string | undefined) {
  if (typeof configured !== 'string' || !secretPattern.test(configured)) {
    throw createError({ statusCode: 503, statusMessage: 'Telegram webhook is not configured' })
  }
  if (!supplied || !secretPattern.test(supplied) || supplied.length !== configured.length
    || !timingSafeEqual(Buffer.from(supplied), Buffer.from(configured))) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram webhook secret' })
  }
}

export async function parseTelegramWebhookBody(chunks: AsyncIterable<Uint8Array | string>) {
  let size = 0
  const buffers: Buffer[] = []
  for await (const chunk of chunks) {
    const buffer = Buffer.from(chunk)
    size += buffer.length
    if (size > TELEGRAM_UPDATE_MAX_BYTES) {
      throw createError({ statusCode: 413, statusMessage: 'Telegram update is too large' })
    }
    buffers.push(buffer)
  }
  try {
    return JSON.parse(Buffer.concat(buffers).toString('utf8')) as unknown
  } catch {
    throw createError({ statusCode: 400, statusMessage: 'Invalid Telegram update JSON' })
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function safeText(value: unknown, max: number) {
  return typeof value === 'string' && value.length <= max && value.trim() && !value.includes('\0') ? value : null
}

function positiveInteger(value: unknown) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : null
}

function telegramUserId(from: unknown) {
  const id = positiveInteger(asRecord(from)?.id)
  return id === null ? null : String(id)
}

type PaymentKind = 'successful_payment' | 'refunded_payment'

interface PaymentEvidence {
  orderId: string | null
  telegramId: string | null
  currency: string | null
  amount: number | null
  chargeId: string | null
}

interface PaymentIncident {
  updateId: number
  kind: PaymentKind
  reason: string
  evidence: PaymentEvidence
}

interface TelegramWebhookHandlers {
  observe?: (kind: PaymentKind | 'pre_checkout_query' | 'ignored', orderId?: string) => void
  approve: (checkout: TelegramStarsCheckout) => Promise<boolean>
  answer: (id: string, approved: boolean) => Promise<void>
  confirm: (payment: NonNullablePayment) => Promise<unknown>
  refund?: (payment: NonNullablePayment) => Promise<unknown>
  support?: (chatId: number, addressedBot?: string) => Promise<void>
  bot?: (update: Record<string, unknown>) => Promise<void>
  archive: (incident: PaymentIncident) => Promise<unknown>
}

type NonNullablePayment = { [Key in keyof PaymentEvidence]: NonNullable<PaymentEvidence[Key]> }

export async function archiveTelegramPaymentIncident(sql: Sql, incident: PaymentIncident) {
  const { updateId, kind, reason, evidence } = incident
  await sql`
    INSERT INTO telegram_stars_webhook_incidents (update_id, kind, reason, evidence)
    VALUES (${updateId}, ${kind}, ${reason}, ${JSON.stringify(evidence)}::text::jsonb)
    ON CONFLICT (update_id) DO NOTHING
  `
}

export async function processTelegramWebhookUpdate(body: unknown, handlers: TelegramWebhookHandlers) {
  const update = asRecord(body)
  const updateId = positiveInteger(update?.update_id)
  if (!update || updateId === null) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid Telegram update' })
  }

  const message = asRecord(update.message)
  if (message && ('successful_payment' in message || 'refunded_payment' in message)) {
    const kind = 'refunded_payment' in message ? 'refunded_payment' : 'successful_payment'
    const payment = asRecord(message[kind])
    const evidence = {
      orderId: safeText(payment?.invoice_payload, 128),
      telegramId: kind === 'refunded_payment' && asRecord(message.chat)?.type === 'private'
        ? telegramUserId(message.chat) : telegramUserId(message.from),
      currency: safeText(payment?.currency, 12),
      amount: positiveInteger(payment?.total_amount),
      chargeId: safeText(payment?.telegram_payment_charge_id, 512),
    }
    handlers.observe?.(kind, evidence.orderId && isTelegramStarsOrderId(evidence.orderId) ? evidence.orderId : undefined)
    const archive = async (reason: string) => {
      try {
        await handlers.archive({ updateId, kind, reason, evidence })
      } catch {
        throw createError({ statusCode: 503, statusMessage: 'Telegram payment evidence could not be saved' })
      }
    }
    if (kind === 'refunded_payment' && !handlers.refund) {
      await archive('refund_requires_reconciliation')
      return
    }
    const { orderId, telegramId, amount, currency, chargeId } = evidence
    if (!orderId || !isTelegramStarsOrderId(orderId) || !telegramId || !amount || !currency || !chargeId) {
      await archive(kind === 'refunded_payment' ? 'invalid_refunded_payment' : 'invalid_successful_payment')
      return
    }
    if (currency !== 'XTR') {
      await archive('currency_mismatch')
      return
    }
    try {
      const apply = kind === 'refunded_payment' ? handlers.refund! : handlers.confirm
      await apply({ orderId, telegramId, amount, currency, chargeId })
    } catch (error) {
      if (error instanceof TelegramStarsPaymentConflictError) await archive(error.reason)
      else if (error instanceof TelegramCreditIdempotencyConflictError) await archive('journal_conflict')
      else if (error instanceof TelegramUserNotFoundError) await archive('payer_not_registered')
      else if (asRecord(error)?.code === '22003') await archive('balance_out_of_range')
      else if (asRecord(error)?.code === '23514') await archive('credit_constraint_conflict')
      else throw createError({ statusCode: 503, statusMessage: 'Telegram payment processing is temporarily unavailable' })
    }
    return
  }

  if ('pre_checkout_query' in update) {
    const query = asRecord(update.pre_checkout_query)
    const id = safeText(query?.id, 512)
    if (!id) throw createError({ statusCode: 400, statusMessage: 'Invalid Telegram checkout query ID' })
    const orderId = safeText(query?.invoice_payload, 128)
    handlers.observe?.('pre_checkout_query', orderId && isTelegramStarsOrderId(orderId) ? orderId : undefined)
    const telegramId = telegramUserId(query?.from)
    const amount = positiveInteger(query?.total_amount)
    const currency = safeText(query?.currency, 12)
    let approved = false
    if (orderId && isTelegramStarsOrderId(orderId) && telegramId
      && amount && amount <= 2_147_483_647 && currency === 'XTR') {
      try {
        approved = await handlers.approve({ id, telegramId, orderId, amount, currency })
      } catch {
        throw createError({ statusCode: 503, statusMessage: 'Telegram checkout is temporarily unavailable' })
      }
    }
    await handlers.answer(id, approved)
    return
  }
  const chat = asRecord(message?.chat)
  const support = typeof message?.text === 'string' && message.text.trim().match(/^\/paysupport(?:@([A-Za-z0-9_]+))?$/i)
  const chatId = positiveInteger(chat?.id)
  if (support && chat?.type === 'private' && chatId !== null && telegramUserId(message?.from) === String(chatId)) {
    await handlers.support?.(chatId, support[1])
  }
  else await handlers.bot?.(update)
  handlers.observe?.('ignored')
}
