import { useDatabase } from '../../../utils/database'
import { requireTelegramUser } from '../../../utils/telegram-auth'
import { listStarsOrderHistory, listStarsOrders } from '../../../utils/telegram-stars-orders'
import { starsOrderIdPattern } from '../../../../shared/types/telegram-stars-history'

export default defineEventHandler((event) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const user = requireTelegramUser(event)
  const { view, cursor } = getQuery(event)
  if (view === 'history') {
    if (cursor !== undefined && (typeof cursor !== 'string' || !starsOrderIdPattern.test(cursor))) {
      throw createError({ statusCode: 400, statusMessage: 'Invalid orders cursor' })
    }
    return listStarsOrderHistory(useDatabase(), user.id, cursor)
  }
  return listStarsOrders(useDatabase(), user.id)
})
