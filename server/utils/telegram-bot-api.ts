import { createError } from 'h3'
import type { RefundApiOutcome, StarsRefundEvidence } from './telegram-stars-refunds'

export interface StarsInvoiceRequest {
  title: string
  description: string
  payload: string
  currency: 'XTR'
  provider_token: ''
  prices: [{ label: string; amount: number }]
}

type PreCheckoutAnswer =
  | { pre_checkout_query_id: string; ok: true }
  | { pre_checkout_query_id: string; ok: false; error_message: string }

async function callTelegramPaymentMethod(
  botToken: string,
  method: 'createInvoiceLink' | 'answerPreCheckoutQuery',
  body: StarsInvoiceRequest | PreCheckoutAnswer,
  timeoutMs: number,
  request: typeof fetch,
) {
  const signal = AbortSignal.timeout(timeoutMs)
  const action = method === 'createInvoiceLink' ? 'invoice request' : 'checkout response'
  let result: { ok?: unknown; result?: unknown } | null
  try {
    const response = await request(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      redirect: 'error',
      signal,
    })
    result = response.ok ? await response.json() : null
  } catch {
    if (signal.aborted) {
      throw createError({ statusCode: 504, statusMessage: `Telegram ${action} timed out` })
    }
    throw createError({ statusCode: 502, statusMessage: `Telegram ${action} failed` })
  }
  return result?.ok === true ? result.result : undefined
}

export async function createTelegramInvoiceLink(botToken: string, invoice: StarsInvoiceRequest, request = fetch) {
  const result = await callTelegramPaymentMethod(botToken, 'createInvoiceLink', invoice, 8_000, request)
  const link = typeof result === 'string' && URL.canParse(result)
    ? new URL(result)
    : null
  if (!link || link.origin !== 'https://t.me' || link.username || link.password || link.pathname === '/') {
    throw createError({ statusCode: 502, statusMessage: 'Telegram did not return a valid invoice link' })
  }
  return link.href
}

export async function answerTelegramPreCheckoutQuery(botToken: string, answer: PreCheckoutAnswer, request = fetch) {
  if (await callTelegramPaymentMethod(botToken, 'answerPreCheckoutQuery', answer, 2_500, request) !== true) {
    throw createError({ statusCode: 502, statusMessage: 'Telegram rejected the checkout response' })
  }
}

async function callStarsApi(botToken: string, method: 'refundStarPayment' | 'getMyStarBalance' | 'getStarTransactions' | 'sendMessage',
  body: object, request: typeof fetch) {
  const response = await request(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    redirect: 'error', signal: AbortSignal.timeout(5_000),
  })
  const envelope = await response.json() as { ok?: boolean; result?: unknown; error_code?: number } | null
  return { status: response.status, ok: response.ok && envelope?.ok === true, envelope }
}

export async function refundTelegramStarPayment(botToken: string, evidence: StarsRefundEvidence, request = fetch): Promise<RefundApiOutcome> {
  const userId = Number(evidence.telegramId)
  if (!Number.isSafeInteger(userId) || userId <= 0) return 'unknown'
  try {
    const { status, ok, envelope } = await callStarsApi(botToken, 'refundStarPayment',
      { user_id: userId, telegram_payment_charge_id: evidence.chargeId }, request)
    if (ok && envelope?.result === true) return 'confirmed'
    if (status === 401 && envelope?.ok === false && envelope.error_code === 401) return 'rejected'
  } catch {
    // A timeout or malformed response cannot establish whether Telegram refunded the payment.
  }
  return 'unknown'
}

export interface TelegramStarAmount {
  amount: number
  nanostar_amount?: number
}

interface TelegramStarPartner {
  type?: string
  transaction_type?: string
  user?: { id?: number }
  invoice_payload?: string
}

export interface TelegramStarTransaction extends TelegramStarAmount {
  id: string
  date: number
  source?: TelegramStarPartner
  receiver?: TelegramStarPartner
}

async function readStarsApi(botToken: string, method: 'getMyStarBalance' | 'getStarTransactions' | 'sendMessage',
  body: object, request: typeof fetch) {
  try {
    const { ok, envelope } = await callStarsApi(botToken, method, body, request)
    if (ok) return envelope?.result
  } catch { /* Never propagate a transport error containing the token-bearing URL. */ }
  throw createError({ statusCode: 503, statusMessage: 'Telegram Stars API unavailable' })
}

export async function getTelegramStarBalance(token: string, request = fetch) {
  const value = await readStarsApi(token, 'getMyStarBalance', {}, request) as TelegramStarAmount | null
  if (!Number.isSafeInteger(value?.amount)) throw createError({ statusCode: 502, statusMessage: 'Invalid Stars balance response' })
  return { amount: value!.amount, nanostar_amount: Number.isSafeInteger(value?.nanostar_amount) ? value!.nanostar_amount : undefined }
}

export async function getTelegramStarTransactions(token: string, offset: number, limit: number, request = fetch) {
  const value = await readStarsApi(token, 'getStarTransactions', { offset, limit }, request) as { transactions?: TelegramStarTransaction[] } | null
  if (!Array.isArray(value?.transactions) || value.transactions.length > limit || !value.transactions.every((item) =>
    item && typeof item.id === 'string' && item.id.length > 0 && Number.isSafeInteger(item.amount) && Number.isSafeInteger(item.date))) {
    throw createError({ statusCode: 502, statusMessage: 'Invalid Stars transactions response' })
  }
  return value.transactions
}

export async function sendTelegramPaymentSupport(token: string, chatId: number, contact: string, request = fetch, pt = false) {
  await readStarsApi(token, 'sendMessage', {
    chat_id: chatId,
    text: pt ? `Se os créditos não apareceram, se você comprou por engano ou precisa de um reembolso, fale com o suporte pelo contato ${contact}. Se souber o número do pedido (orderId), informe-o e descreva o problema. Não envie senhas nem códigos de acesso.`
      : `Если расклады не начислились, покупка ошибочная или нужен возврат, обратитесь в поддержку: ${contact}. Если знаете номер заказа Taro (orderId), приложите его и кратко опишите проблему. Пароли и коды входа не нужны.`,
  }, request)
}
