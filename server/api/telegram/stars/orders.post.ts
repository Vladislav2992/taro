import { useDatabase } from '../../../utils/database'
import { getTelegramBotToken, requireTelegramUser } from '../../../utils/telegram-auth'
import { createTelegramInvoiceLink } from '../../../utils/telegram-bot-api'
import { createStarsOrder, parseStarsOrderRequest } from '../../../utils/telegram-stars-orders'

export default defineEventHandler(async (event) => {
  const user = requireTelegramUser(event)
  const input = parseStarsOrderRequest(await readBody<unknown>(event))
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return createStarsOrder(useDatabase(), user.id, input, useRuntimeConfig(event),
    (invoice) => createTelegramInvoiceLink(getTelegramBotToken(event), invoice))
})
