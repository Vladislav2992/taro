interface TelegramUser {
  id: string
}

interface TelegramReferralData {
  referralLink: string
  invitedCount: number
  rewardedCount: number
}

interface TelegramWebApp {
  initData?: string
  colorScheme?: 'light' | 'dark'
  themeParams?: Record<string, string>
  openTelegramLink?: (url: string) => void
  BackButton?: {
    show: () => void
    hide: () => void
    onClick: (callback: () => void) => void
    offClick: (callback: () => void) => void
  }
  ready?: () => void
  expand?: () => void
}

export const useTelegram = () => {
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

    referralLoading.value = true
    referralError.value = null
    try {
      referralData.value = await $fetch<TelegramReferralData>('/api/telegram/referral', {
        headers: { 'x-telegram-init-data': initData.value },
      })
    } catch {
      referralError.value = 'Не удалось загрузить приглашения.'
    } finally {
      referralLoading.value = false
    }
  }

  const refreshAccount = async () => {
    if (!import.meta.client || !initData.value || accountRefreshing.value) return

    accountRefreshing.value = true
    try {
      const response = await $fetch<{ user: TelegramUser; freeReadingsBalance: number }>('/api/auth/telegram', {
        method: 'POST',
        body: { initData: initData.value },
      })
      user.value = response.user
      balance.value = response.freeReadingsBalance
      authError.value = null
      await refreshReferralData()
    } catch {
      authError.value = 'Не удалось обновить данные Telegram.'
    } finally {
      accountRefreshing.value = false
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
    user,
    balance,
    authError,
    referralData,
    referralLoading,
    referralError,
    waitForInitialization,
    refreshAccount,
    refreshReferralData,
    openTelegramShare,
  }
}

export type { TelegramWebApp }
