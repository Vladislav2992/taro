import { requireTelegramUser } from '../../../utils/telegram-auth'
import { getStarsPackages } from '../../../utils/telegram-stars-packages'

export default defineEventHandler((event) => {
  requireTelegramUser(event)
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  return getStarsPackages(useRuntimeConfig(event), getHeader(event, 'x-arcanum-locale'))
})
