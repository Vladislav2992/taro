import tailwindcss from '@tailwindcss/vite'
import { addPlugin } from '@nuxt/kit'
import { fileURLToPath } from 'node:url'

export default defineNuxtConfig({
  app: {
    head: {
      link: [{ rel: 'icon', type: 'image/svg', href: '/icon.svg' }],
      meta: [{ name: 'viewport', content: 'width=device-width, initial-scale=1, viewport-fit=cover' }],
      script: [{ src: 'https://telegram.org/js/telegram-web-app.js?63' }]
    }
  },
  ssr: true,
  nitro: {
    replace: { __TARO_RESILIENCE_BUILD__: JSON.stringify(process.env.TARO_RESILIENCE_BUILD === '1') },
    ...(process.env.TARO_RESILIENCE_BUILD === '1' ? { vercel: { functions: { maxDuration: 45 } } } : {}),
  },
  runtimeConfig: {
    enableDevReading: false,
    telegramReadingStartsEnabled: true,
    telegramManagedGenerationEnabled: false,
    telegramReadingRecoveryScheduledEnabled: false,
    telegramReadingRecoveryScheduledSecret: '',
    deepseekApiKey: process.env.DEEPSEEK_API_KEY,
    telegramBotToken: '',
    telegramBotUsername: '',
    telegramWebhookSecret: '',
    telegramPaymentSupport: '',
    starsOperatorToken: '',
    starsOperatorLabel: '',
    starsPriceSingle: '',
    starsPriceMedium: '',
    starsPriceLarge: '',
    starsOrderTtlMinutes: 30,
    databaseUrl: '',
  },
  compatibilityDate: '2025-07-15',
  devtools: { enabled: true },
  modules: ['@nuxt/eslint', '@pinia/nuxt', '@nuxt/image', (_options, nuxt) => {
    if (!nuxt.options.dev || process.env.TARO_DEV_MOCK !== '1') return
    nuxt.options.devtools.enabled = false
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
