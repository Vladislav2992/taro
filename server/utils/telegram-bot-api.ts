import { createError } from 'h3'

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
