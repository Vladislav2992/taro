import { taroFetch } from '../utils/taro-client'

const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeStyle: 'short' })

export function formatSavedReadingDate(date: string) {
  return dateFormat.format(new Date(date))
}

export function savedReadingErrorStatus(error: unknown) {
  return typeof error === 'object' && error !== null && 'statusCode' in error ? error.statusCode : undefined
}

export function useSavedReadingsAccess() {
  const telegram = useTelegram()
  const session = computed(() => import.meta.client && telegram.isTelegram.value && telegram.user.value
    ? telegram.initData.value : '')
  const checkingAccess = computed(() => !telegram.initialized.value || telegram.accountLoading.value)
  const accessMessage = computed(() => telegram.isTelegram.value
    ? telegram.authError.value || 'Для просмотра раскладов войдите через Telegram.'
    : 'Откройте приложение из чата с ботом Taro в Telegram, чтобы увидеть свои расклады.')

  const request = <T,>(path: string, signal: AbortSignal) => taroFetch<T>(path, {
    headers: { 'x-telegram-init-data': session.value },
    signal,
    retry: 0,
  })

  return { session, checkingAccess, accessMessage, request }
}
