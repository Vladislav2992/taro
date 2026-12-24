import { resolveLocale } from '../../../shared/utils/locale'
import { createError, defineEventHandler, getHeader, getRequestWebStream } from 'h3'
import type { H3Event } from 'h3'
import { useDatabase, withTelegramCheckoutDatabase } from '../../utils/database'
import { getTelegramBotToken } from '../../utils/telegram-auth'
import { handleBotCommand, parseBotCommand } from '../../utils/telegram-bot-commands'
import { answerTelegramPreCheckoutQuery, sendTelegramPaymentSupport } from '../../utils/telegram-bot-api'
import { finalizeStarsRefund } from '../../utils/telegram-stars-refunds'
import { confirmTelegramStarsPurchase } from '../../utils/telegram-credits'
import { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } from '../../utils/telegram-stars-checkout'
import {
  archiveTelegramPaymentIncident,
  parseTelegramWebhookBody,
  processTelegramWebhookUpdate,
  TELEGRAM_UPDATE_MAX_BYTES,
  verifyTelegramWebhookSecret,
} from '../../utils/telegram-stars-webhook'

// Only for user-facing copy. Never wait for translation on the approval path.
async function paymentLanguage(id: string, language: unknown) {
  const fallback = resolveLocale(null, language)
  try {
    const sql = useDatabase()
    const query = sql`SELECT u.locale, c.locale AS contact_locale
      FROM (SELECT ${id}::text AS telegram_id) sender
      LEFT JOIN telegram_users u USING (telegram_id) LEFT JOIN telegram_bot_contacts c USING (telegram_id)`
    const rows = await Promise.race([
      query,
      new Promise<undefined>(resolve => setTimeout(resolve, 250)),
    ])
    const profile = rows?.[0]
    return resolveLocale(profile?.locale, language, profile?.contact_locale)
  } catch {
    return fallback
  }
}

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
  const started = performance.now()
  let kind: string | undefined
  let orderId: string | undefined
  let stage = 'secret'
  let status = 200
  const trace = (name: string, fields: Record<string, string | number | boolean> = {}) =>
    console.info('[stars webhook]', { event: name, kind, orderId, ...fields })
  const traceDatabaseError = (cause: unknown) => {
    const code = cause && typeof cause === 'object' && 'code' in cause ? cause.code : undefined
    if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) trace('database_error', { code })
  }
  trace('received')
  try {
    verifyTelegramWebhookSecret(useRuntimeConfig(event).telegramWebhookSecret, getHeader(event, 'x-telegram-bot-api-secret-token'))
    trace('secret_verified')
    stage = 'body'
    const botToken = getTelegramBotToken(event)
    if (Number(getHeader(event, 'content-length')) > TELEGRAM_UPDATE_MAX_BYTES) {
      throw createError({ statusCode: 413, statusMessage: 'Telegram update is too large' })
    }
    const body = await parseTelegramWebhookBody(requestChunks(event))
    // Read only presentation metadata from the authenticated update.
    const update = body as { pre_checkout_query?: { from?: { language_code?: unknown } }
      message?: { from?: { language_code?: unknown } } } | null
    let checkoutUser: string | undefined
    stage = 'dispatch'
    await processTelegramWebhookUpdate(body, {
      observe: (eventKind, id) => {
        kind = eventKind
        orderId = id
        trace('update')
      },
      approve: async (checkout) => {
        checkoutUser = checkout.telegramId
        stage = 'checkout_decision'
        trace('checkout_started')
        const approved = await runTelegramCheckoutWithBudget((signal) =>
          withTelegramCheckoutDatabase(signal, async (sql) => {
            try {
              return await approveTelegramStarsCheckout(sql, checkout, signal,
                (step, duration) => trace(step, { durationMs: Math.round(duration) }))
            } catch (cause) {
              traceDatabaseError(cause)
              throw cause
            }
          }))
        trace('checkout_decision', { approved })
        return approved
      },
      answer: async (id, approved) => {
        const language = update?.pre_checkout_query?.from?.language_code
        const locale = approved || !checkoutUser ? undefined : await paymentLanguage(checkoutUser, language)
        stage = 'answer_pre_checkout'
        const answerStarted = performance.now()
        trace('answer_started', { approved })
        try {
          await answerTelegramPreCheckoutQuery(botToken, approved
            ? { pre_checkout_query_id: id, ok: true }
            : { pre_checkout_query_id: id, ok: false, error_message: (locale ?? resolveLocale(null, language)) === 'pt-BR'
                  ? 'Pedido indisponível. Abra o Arcanum e crie um novo pedido.'
                  : 'Заказ недоступен. Откройте Taro и создайте новый заказ.' })
          trace('answer_accepted', { durationMs: Math.round(performance.now() - answerStarted) })
        } catch (cause) {
          trace('answer_failed', { durationMs: Math.round(performance.now() - answerStarted) })
          throw cause
        }
      },
      confirm: async (payment) => {
        stage = 'confirm_payment'
        trace('payment_started')
        try {
          const result = await confirmTelegramStarsPurchase(useDatabase(), payment)
          trace('payment_processed')
          return result
        } catch (cause) {
          traceDatabaseError(cause)
          throw cause
        }
      },
      refund: async (payment) => {
        stage = 'confirm_refund'
        await finalizeStarsRefund(useDatabase(), payment)
        trace('refund_processed')
      },
      support: async (chatId, addressedBot) => {
        const config = useRuntimeConfig(event)
        const username = String(config.telegramBotUsername || process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '')
        if (addressedBot && addressedBot.toLowerCase() !== username.toLowerCase()) return
        stage = 'payment_support'
        const contact = config.telegramPaymentSupport.trim()
        const pt = await paymentLanguage(String(chatId), update?.message?.from?.language_code) === 'pt-BR'
        await sendTelegramPaymentSupport(botToken, chatId, contact || (pt
          ? 'do responsável indicado na descrição do bot' : 'чат с владельцем Taro из описания бота'), fetch, pt)
      },
      archive: async (incident) => {
        stage = 'archive_incident'
        await archiveTelegramPaymentIncident(useDatabase(), incident)
        trace('incident_saved')
      },
      bot: async (update) => {
        const config = useRuntimeConfig(event)
        const username = String(config.telegramBotUsername || process.env.TELEGRAM_BOT_USERNAME || '').replace(/^@/, '')
        const command = parseBotCommand(update, username)
        if (!command) return
        stage = 'bot_command'
        try {
          await handleBotCommand(useDatabase(), command, {
            token: botToken, appUrl: config.botMiniAppUrl, channelUrl: config.botChannelUrl,
          })
        } catch (cause) {
          traceDatabaseError(cause)
          throw createError({ statusCode: 503, statusMessage: 'Telegram bot command processing is temporarily unavailable' })
        }
      },
    })
    return { ok: true }
  } catch (error) {
    if (error && typeof error === 'object' && 'statusCode' in error && typeof error.statusCode === 'number') {
      status = error.statusCode
    } else status = 500
    if (stage === 'secret') trace('secret_rejected', { status })
    throw error
  } finally {
    trace('finished', { stage, status, durationMs: Math.round(performance.now() - started) })
  }
})
