import { isLocale } from '../../shared/utils/locale'
import { taroFetch } from '../utils/taro-client'
interface TelegramUser {
  id: string
  firstName?: string
}

interface TelegramReferralData {
  referralLink: string
  invitedCount: number
  rewardedCount: number
}

interface TelegramWebApp {
  initData?: string
  initDataUnsafe?: {
    user?: {
      id: number
      language_code?: string
      first_name?: string
      last_name?: string
      username?: string
      photo_url?: string
    }
  }
  colorScheme?: 'light' | 'dark'
  themeParams?: Record<string, string>
  openTelegramLink?: (url: string) => void
  openInvoice?: (url: string, callback: (status: TelegramInvoiceStatus) => void) => void
  BackButton?: {
    show: () => void
    hide: () => void
    onClick: (callback: () => void) => void
    offClick: (callback: () => void) => void
  }
  ready?: () => void
  expand?: () => void
}

type TelegramInvoiceStatus = 'paid' | 'cancelled' | 'failed' | 'pending'

export const useTelegram = () => {
  const { t, locale, revision } = useArcanumLocale()
  const isTelegram = useState('telegram-is-telegram', () => false)
  const initialized = useState('telegram-initialized', () => false)
  const initData = useState('telegram-init-data', () => '')
  const user = useState<TelegramUser | null>('telegram-user', () => null)
  const balance = useState<number | null>('telegram-free-readings-balance', () => null)
  const authError = useState<string | null>('telegram-auth-error', () => null)
  const referralData = useState<TelegramReferralData | null>('telegram-referral-data', () => null)
  const referralLoading = useState('telegram-referral-loading', () => false)
  const referralError = useState<string | null>('telegram-referral-error', () => null)
  const accountRefreshing = useState('telegram-account-refreshing', () => false)

  const accountLoading = computed(() => accountRefreshing.value && !user.value)
  const setInitData = (value: string) => {
    if (initData.value === value) return
    initData.value = value
    user.value = null
    balance.value = null
    authError.value = null
    referralData.value = null
    referralError.value = null
    referralLoading.value = false
    accountRefreshing.value = false
  }

  const waitForInitialization = async () => {
    if (!import.meta.client || initialized.value) return

    await new Promise<void>((resolve) => {
      let stopWatching = () => {}
      const finish = () => {
        window.clearTimeout(timeoutId)
        stopWatching()
        resolve()
      }
      stopWatching = watch(initialized, (value) => {
        if (value) finish()
      })
      const timeoutId = window.setTimeout(finish, 8_000)
    })
  }

  const refreshReferralData = async () => {
    if (!import.meta.client || !isTelegram.value || !user.value || !initData.value || referralLoading.value) return

    const requestInitData = initData.value
    const requestUserId = user.value.id
    const isCurrent = () => initData.value === requestInitData && user.value?.id === requestUserId
    referralLoading.value = true
    referralError.value = null
    try {
      const data = await taroFetch<TelegramReferralData>('/api/telegram/referral', {
        headers: { 'x-telegram-init-data': requestInitData },
      })
      if (isCurrent()) referralData.value = data
    } catch {
      if (isCurrent()) referralError.value = t('inviteError')
    } finally {
      if (isCurrent()) referralLoading.value = false
    }
  }

  const refreshAccount = async () => {
    if (!import.meta.client || !initData.value || accountRefreshing.value) return false

    const requestInitData = initData.value
    const languageRevision = revision.value
    accountRefreshing.value = true
    try {
      const response = await taroFetch<{ locale?: string; user: TelegramUser; freeReadingsBalance: number }>('/api/auth/telegram', {
        method: 'POST',
        timeout: 8_000,
        retry: 0,
        body: { initData: requestInitData, browser: navigator.language },
      })
      if (initData.value !== requestInitData) return false
      if (revision.value === languageRevision && isLocale(response.locale)) locale.value = response.locale
      user.value = response.user
      balance.value = response.freeReadingsBalance
      authError.value = null
      void refreshReferralData()
      return true
    } catch {
      if (initData.value === requestInitData) authError.value = t('telegramError')
      return false
    } finally {
      if (initData.value === requestInitData) accountRefreshing.value = false
    }
  }

  const openTelegramShare = (url: string) => {
    if (!import.meta.client || !isTelegram.value) return false
    const webApp = (window as Window & { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp
    if (typeof webApp?.openTelegramLink !== 'function') return false

    webApp.openTelegramLink(url)
    return true
  }

  return {
    isTelegram,
    initialized,
    initData,
    setInitData,
    user,
    balance,
    authError,
    accountLoading, accountRefreshing,
    referralData,
    referralLoading,
    referralError,
    waitForInitialization,
    refreshAccount,
    refreshReferralData,
    openTelegramShare,
  }
}

export type { TelegramWebApp, TelegramInvoiceStatus }
