import { resolveLocale } from '../../shared/utils/locale'
import { taroStorage } from '../utils/taro-client'
import { readTelegramReadingDraft } from '../utils/telegram-reading-draft'
import type { TelegramWebApp } from '~/composables/useTelegram'

export default defineNuxtPlugin((nuxtApp) => {
  const { t, locale } = useArcanumLocale()
  const fallback = useState<string>('locale-fallback')
  const telegram = useTelegram()
  const router = useRouter()
  const starsModal = useTelegramStarsModal()
  const cleanup = new AbortController()
  nuxtApp.vueApp.onUnmount(() => cleanup.abort())

  const initializeTelegram = () => {
    const webApp = (window as Window & { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp
    if (!webApp) return false

    telegram.setInitData(webApp.initData ?? '')
    const queryParams = new URLSearchParams(window.location.search)
    const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
    const isTelegramLaunch = Boolean(telegram.initData.value)
      || queryParams.has('tgWebAppVersion')
      || hashParams.has('tgWebAppVersion')

    if (isTelegramLaunch) {
      locale.value = resolveLocale(null, webApp.initDataUnsafe?.user?.language_code, navigator.language, fallback.value)
      telegram.isTelegram.value = true
      webApp.ready?.()
      webApp.expand?.()
      document.documentElement.style.colorScheme = webApp.colorScheme ?? 'dark'
      for (const [key, value] of Object.entries(webApp.themeParams ?? {})) {
        if (/^[a-z_]+$/.test(key) && typeof value === 'string') {
          document.documentElement.style.setProperty(`--tg-${key.replaceAll('_', '-')}`, value)
        }
      }

      if (telegram.initData.value) {
        void telegram.refreshAccount()
        document.addEventListener('visibilitychange', () => {
          if (document.hidden) return
          telegram.setInitData(webApp.initData ?? '')
          void telegram.refreshAccount()
        }, { signal: cleanup.signal })
      } else {
        telegram.authError.value = t('noData')
      }

      const backButton = webApp.BackButton
      if (backButton) {
        const updateBackButton = (path: string) => {
          if (path === '/' && !starsModal.value) {
            backButton.hide()
            return
          }
          backButton.show()
        }
        const onBack = () => {
          if (starsModal.value) {
            starsModal.value = false
            return
          }
          const path = router.currentRoute.value.path
          if (/^\/account\/readings\/[^/]+/.test(path)) {
            void router.push({ path: '/account', query: { tab: 'readings' } })
            return
          }
          if (path === '/result') {
            const owner = telegram.user.value?.id
            const id = owner && readTelegramReadingDraft(taroStorage(), owner)?.layout.id
            if (id) {
              void router.push({ path: `/spreads/${encodeURIComponent(id)}`, query: { resume: '1' } })
              return
            }
          }
          void router.push('/')
        }

        backButton.onClick(onBack)
        const stop = watch([() => router.currentRoute.value.path, starsModal], ([path]) => updateBackButton(path), { immediate: true })
        cleanup.signal.addEventListener('abort', () => {
          stop()
          backButton.offClick?.(onBack)
        }, { once: true })
      }
    }

    telegram.initialized.value = true
    return true
  }

  // Keep the initial render identical to SSR until Telegram can identify the account.
  onNuxtReady(() => {
    locale.value = resolveLocale(null, null, navigator.language, fallback.value)
    if (initializeTelegram()) return

    const script = document.querySelector<HTMLScriptElement>(
      'script[src*="telegram.org/js/telegram-web-app.js"]'
    )
    let attempts = 0
    const retryInitialization = () => {
      if (telegram.initialized.value) return
      attempts += 1
      if (initializeTelegram()) {
        if (pollId !== undefined) window.clearInterval(pollId)
        return
      }
      if (attempts >= 160) {
        if (pollId !== undefined) window.clearInterval(pollId)
        telegram.initialized.value = true
      }
    }

    script?.addEventListener('load', () => {
      retryInitialization()
      const queryParams = new URLSearchParams(window.location.search)
      const hashParams = new URLSearchParams(window.location.hash.replace(/^#/, ''))
      const hasTelegramLaunchParams = queryParams.has('tgWebAppVersion')
        || hashParams.has('tgWebAppVersion')
      if (!telegram.initialized.value && !hasTelegramLaunchParams) {
        if (pollId !== undefined) window.clearInterval(pollId)
        telegram.initialized.value = true
      }
    }, { once: true, signal: cleanup.signal })
    script?.addEventListener('error', () => {
      if (pollId !== undefined) window.clearInterval(pollId)
      telegram.initialized.value = true
    }, { once: true, signal: cleanup.signal })
    const pollId = window.setInterval(retryInitialization, 50)
    cleanup.signal.addEventListener('abort', () => window.clearInterval(pollId), { once: true })
  })
})
