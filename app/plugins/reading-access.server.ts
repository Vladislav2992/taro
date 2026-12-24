import { isDevReadingEnabled } from '../../server/utils/dev-reading'

export default defineNuxtPlugin(() => {
  useState('locale-fallback', () => process.env.ARCANUM_FALLBACK_LOCALE === 'ru' ? 'ru' : 'pt-BR')
  const config = useRuntimeConfig()
  const username = String(config.telegramBotUsername || process.env.TELEGRAM_BOT_USERNAME || '')
    .replace(/^@/, '')

  useState('dev-reading-enabled', () => isDevReadingEnabled(config.enableDevReading))
  useState('telegram-mini-app-url', () => /^[A-Za-z0-9_]+$/.test(username)
    ? `https://t.me/${username}?startapp`
    : '')
})
