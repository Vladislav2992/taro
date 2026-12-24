import tailwindcss from '@tailwindcss/vite'
import { addPlugin } from '@nuxt/kit'
import { fileURLToPath } from 'node:url'

export default defineNuxtConfig({
  app: {
    head: {
      link: [{ rel: 'icon', type: 'image/svg', href: '/icon.svg' }],
      meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' }],
      script: [{ src: 'https://telegram.org/js/telegram-web-app.js?63', async: true }]
    }
  },
  ssr: true,
  runtimeConfig: {
    enableDevReading: false,
    telegramReadingStartsEnabled: true,
    telegramManagedGenerationEnabled: false,
    telegramReadingRecoveryScheduledEnabled: false,
    telegramReadingRecoveryScheduledSecret: '',
    telegramBotToken: '',
    telegramBotUsername: '',
    telegramWebhookSecret: '',
    telegramPaymentSupport: '',
    botMiniAppUrl: '',
    botChannelUrl: '',
    botNotificationsEnabled: false,
    botNotificationBatchSize: 50,
    botNotificationTestIds: '',
    botNotificationIntervals: '3:3,14:7,30:14,90',
    starsOperatorToken: '',
    starsOperatorLabel: '',
    starsPriceSingle: '',
    starsPriceMedium: '',
    starsPriceLarge: '',
    starsOrderTtlMinutes: 30,
    databaseUrl: '',
  },
  compatibilityDate: '2025-07-15',
  devtools: { enabled: false },
  modules: ['@nuxt/eslint', '@pinia/nuxt', (_options, nuxt) => {
    if (!nuxt.options.dev || process.env.TARO_DEV_MOCK !== '1') return
    nuxt.options.vite.optimizeDeps ??= {}
    nuxt.options.vite.optimizeDeps.include ??= []
    nuxt.options.vite.optimizeDeps.include.push('markdown-it')
    nuxt.options.app.head.script = nuxt.options.app.head.script?.filter((script) =>
      typeof script.src !== 'string' || !script.src.includes('telegram.org/js/telegram-web-app.js'))
    addPlugin({ src: fileURLToPath(new URL('./app/mock/bootstrap.client.ts', import.meta.url)), order: -20 })
  }],
  css: ['~/assets/css/main.css', '~/assets/css/global.sass'],
  vite: {
    css: {
      preprocessorOptions: {
        sass: {
          additionalData: '@use "@/assets/css/vars.sass" as *\n'
        }
      }
    },
    plugins: [
      tailwindcss(),      
    ]
  },
})
