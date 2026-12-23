import { requireTelegramUser } from '../../utils/telegram-auth'
import { useDatabase } from '../../utils/database'
import { isLocale } from '../../../shared/utils/locale'

export default defineEventHandler(async event => {
  const user = requireTelegramUser(event)
  const locale = (await readBody(event))?.locale
  if (!isLocale(locale)) throw createError({ statusCode: 400 })
  const sql = useDatabase()
  const [profile] = await sql`UPDATE telegram_users SET locale = ${locale} WHERE telegram_id = ${user.id} RETURNING locale`
  if (!profile) throw createError({ statusCode: 404 })
  return { locale }
})
