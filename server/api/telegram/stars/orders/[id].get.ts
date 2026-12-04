import { useDatabase } from '../../../../utils/database'
import { requireTelegramUser } from '../../../../utils/telegram-auth'
import { getStarsOrder } from '../../../../utils/telegram-stars-orders'

export default defineEventHandler((event) => {
  const user = requireTelegramUser(event)
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return getStarsOrder(useDatabase(), user.id, getRouterParam(event, 'id'))
})
