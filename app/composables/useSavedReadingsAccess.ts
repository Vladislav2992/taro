import { taroFetch } from '../utils/taro-client'



export function formatSavedReadingDate(date: string, locale = 'ru') {
  const dateFormat = new Intl.DateTimeFormat(locale, { dateStyle: 'long', timeStyle: 'short' })
  return dateFormat.format(new Date(date))
}

export function savedReadingErrorStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined
}

export function useSavedReadingsAccess() {
  const { t } = useArcanumLocale()
  const telegram = useTelegram()
  const session = computed(() => import.meta.client && telegram.isTelegram.value && telegram.user.value
    ? telegram.initData.value : '')
  const checkingAccess = computed(() => !telegram.initialized.value || telegram.accountLoading.value)
  const accessMessage = computed(() => telegram.isTelegram.value
    ? telegram.authError.value || t('loginHistory')
    : t('openHistory'))

  const request = <T,>(path: string, signal: AbortSignal) => taroFetch<T>(path, {
    headers: { 'x-telegram-init-data': session.value },
    signal,
    retry: 0,
  })

  return { session, checkingAccess, accessMessage, request }
}
