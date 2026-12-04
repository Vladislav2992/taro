import { createError, defineEventHandler, getHeader, getRequestWebStream } from 'h3'
import type { H3Event } from 'h3'
import { useDatabase, withTelegramCheckoutDatabase } from '../../utils/database'
import { getTelegramBotToken } from '../../utils/telegram-auth'
import { answerTelegramPreCheckoutQuery } from '../../utils/telegram-bot-api'
import { confirmTelegramStarsPurchase } from '../../utils/telegram-credits'
import { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } from '../../utils/telegram-stars-checkout'
import {
  archiveTelegramPaymentIncident,
  parseTelegramWebhookBody,
  processTelegramWebhookUpdate,
  TELEGRAM_UPDATE_MAX_BYTES,
  verifyTelegramWebhookSecret,
} from '../../utils/telegram-stars-webhook'

async function* requestChunks(event: H3Event) {
  const request = event.node.req
  if (!event.web?.request?.body && typeof request.iterator === 'function'
    && !request.readableEnded && !('rawBody' in request) && !('body' in request)) {
    yield* request.iterator({ destroyOnReturn: false })
    return
  }
  const reader = getRequestWebStream(event)?.getReader()
  if (!reader) return
  let done = false
  try {
    while (true) {
      const chunk = await reader.read()
      done = chunk.done
      if (done) return
      yield chunk.value
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

export default defineEventHandler(async (event) => {
  verifyTelegramWebhookSecret(useRuntimeConfig(event).telegramWebhookSecret, getHeader(event, 'x-telegram-bot-api-secret-token'))
  const botToken = getTelegramBotToken(event)
  if (Number(getHeader(event, 'content-length')) > TELEGRAM_UPDATE_MAX_BYTES) {
    throw createError({ statusCode: 413, statusMessage: 'Telegram update is too large' })
  }
  const body = await parseTelegramWebhookBody(requestChunks(event))
  await processTelegramWebhookUpdate(body, {
    approve: (checkout) => runTelegramCheckoutWithBudget((signal) =>
      withTelegramCheckoutDatabase(signal, (sql) => approveTelegramStarsCheckout(sql, checkout, signal))),
    answer: (id, approved) => answerTelegramPreCheckoutQuery(botToken, approved
      ? { pre_checkout_query_id: id, ok: true }
      : { pre_checkout_query_id: id, ok: false, error_message: 'Заказ недоступен. Откройте Taro и создайте новый заказ.' }),
    confirm: (payment) => confirmTelegramStarsPurchase(useDatabase(), payment),
    archive: (incident) => archiveTelegramPaymentIncident(useDatabase(), incident),
  })
  return { ok: true }
})
