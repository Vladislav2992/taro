import { isTelegramStarsOrderId } from '../../../utils/telegram-stars-checkout'
import { useDatabase } from '../../../utils/database'
import { getTelegramBotToken } from '../../../utils/telegram-auth'
import { requireStarsOperator } from '../../../utils/telegram-stars-operator'
import { requestStarsRefund } from '../../../utils/telegram-stars-refunds'
import { refundTelegramStarPayment } from '../../../utils/telegram-bot-api'

export default defineEventHandler(async (event) => {
  const operator = requireStarsOperator(event)
  const body = await readBody<{ orderId?: unknown; confirmation?: unknown; requestId?: unknown }>(event)
  if (typeof body?.orderId !== 'string' || !isTelegramStarsOrderId(body.orderId)
    || (body.confirmation !== undefined && body.confirmation !== body.orderId)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid order or refund confirmation' })
  }
  const orderId = body.orderId.toLowerCase()
  const execute = body.confirmation !== undefined
  if (execute && (typeof body.requestId !== 'string' || !isTelegramStarsOrderId(body.requestId))) {
    throw createError({ statusCode: 400, statusMessage: 'Refund confirmation requires a UUID requestId' })
  }
  const token = execute ? getTelegramBotToken(event) : ''
  console.info('[stars operator]', { action: 'refund_requested', orderId, operator, execute })
  try {
    const result = await requestStarsRefund(useDatabase(), orderId, operator, execute,
      (evidence) => refundTelegramStarPayment(token, evidence),
      typeof body.requestId === 'string' ? body.requestId.toLowerCase() : undefined)
    console.info('[stars operator]', { action: 'refund_result', orderId, operator, status: result.status })
    return result
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Refund outcome requires reconciliation' })
  }
})
