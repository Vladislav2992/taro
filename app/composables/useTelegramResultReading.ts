import { taroFetch, taroStorage } from '../utils/taro-client'
import {
  consumeTelegramReadingStart, parseReadingDraftValue, prepareTelegramReading,
  readTelegramReadingDraft, saveTelegramReadingDraft,
} from '../utils/telegram-reading-draft'
import type { TelegramReadingDraft } from '../utils/telegram-reading-draft'
import {
  getConfirmedTelegramReadingState, readingCreditMessage, requestTelegramReadingWithRecovery, TelegramReadingStillProcessingError,
} from '../utils/telegram-reading-recovery'
import type { ReadingCreditOutcome } from '../utils/telegram-reading-recovery'

type ReadingStatus = 'processing' | 'completed' | 'failed' | 'legacy_pending' | 'not_found'
interface ReadingResponse {
  status: ReadingStatus
  interpretation?: string
  freeReadingsBalance?: number
  retryAfterMs?: number
  creditOutcome?: ReadingCreditOutcome
}

export function useTelegramResultReading(interpretation: Ref<string | null>, showDraft: (draft: TelegramReadingDraft | null) => void) {
  const telegram = useTelegram()
  const draft = shallowRef<TelegramReadingDraft | null>(null)
  const readingId = ref('')
  const state = ref<ReadingStatus | 'unknown' | 'insufficient_credit' | 'none'>('none')
  const message = ref('')
  const busy = ref(false)
  const loadingMessage = ref('')
  const ready = computed(() => state.value === 'completed')
  const canVerify = computed(() => !!readingId.value && !ready.value && state.value !== 'failed')
  const canRetry = computed(() => state.value === 'failed' && draft.value !== null)
  const canContinue = computed(() => !!draft.value && (state.value === 'insufficient_credit'
    || (state.value === 'not_found' && !draft.value.startAttempted)))
  let active: AbortController | undefined
  let legacyDraft: TelegramReadingDraft | null = null
  let enabled = false
  let disposed = false

  function applyOutcome(result: ReadingResponse, owner: string) {
    if (!draft.value && legacyDraft && result.status !== 'not_found') {
      draft.value = legacyDraft
      saveTelegramReadingDraft(taroStorage(), owner, legacyDraft)
      showDraft(legacyDraft)
    }
    state.value = result.status
    if (result.status === 'completed' && typeof result.interpretation === 'string' && typeof result.freeReadingsBalance === 'number') {
      interpretation.value = result.interpretation
      telegram.balance.value = result.freeReadingsBalance
      void telegram.refreshReferralData()
    } else if (result.status === 'failed') {
      const credit = result.creditOutcome ?? 'unconfirmed'
      if (credit === 'unconfirmed') state.value = 'unknown'
      message.value = `Не удалось завершить расклад. ${readingCreditMessage(credit)}`
      if (typeof result.freeReadingsBalance === 'number') telegram.balance.value = result.freeReadingsBalance
    } else if (result.status === 'legacy_pending') {
      message.value = 'Старая попытка ещё не закрыта. Проверьте результат позже или обратитесь в поддержку.'
    } else if (result.status === 'not_found') {
      if (draft.value?.needsCredit) state.value = 'insufficient_credit'
      message.value = state.value === 'insufficient_credit'
        ? 'Для этого расклада нужен один кредит. Карты сохранены.'
        : 'Сохранённая попытка пока не найдена.'
    } else {
      state.value = 'unknown'
      message.value = 'Не удалось подтвердить результат. Проверьте его позже.'
    }
  }

  async function run(start: boolean) {
    const owner = telegram.user.value?.id
    const initData = telegram.initData.value
    const id = readingId.value
    if (active || disposed || !enabled || !owner || !initData || !id || (start && !draft.value)) return
    const controller = new AbortController()
    active = controller
    busy.value = true
    message.value = ''
    loadingMessage.value = start ? '' : 'Проверяем расклад'
    const isCurrent = () => !controller.signal.aborted && !disposed && telegram.user.value?.id === owner
      && telegram.initData.value === initData && readingId.value === id
    const options = { method: 'POST' as const, signal: controller.signal, retry: 0, headers: { 'x-telegram-init-data': initData } }
    try {
      if (start && draft.value) {
        const selection = { ...draft.value, startAttempted: true, needsCredit: false }
        draft.value = selection
        saveTelegramReadingDraft(taroStorage(), owner, selection)
        const { cards, layout } = selection
        try {
          const result = await taroFetch<ReadingResponse>('/api/telegram/free-reading', {
            ...options, body: { readingId: id, cards, layout, question: 'Что означает этот расклад?' },
          })
          if (!isCurrent()) return
          if (result.status === 'completed') return applyOutcome(result, owner)
        } catch (error) {
          if (!isCurrent()) return
          if (getConfirmedTelegramReadingState(error) === 'insufficient_credit') {
            const waitingForCredit = { ...selection, needsCredit: true }
            draft.value = waitingForCredit
            saveTelegramReadingDraft(taroStorage(), owner, waitingForCredit)
            state.value = 'insufficient_credit'
            message.value = 'Для этого расклада нужен один кредит. Карты сохранены.'
            void telegram.refreshAccount()
            return
          }
        }
      }
      const result = await requestTelegramReadingWithRecovery(
        () => taroFetch<ReadingResponse>(`/api/telegram/readings/${encodeURIComponent(id)}/recover`, { ...options, timeout: 8000 }),
        {
          signal: controller.signal,
          onProcessing: () => { if (isCurrent()) loadingMessage.value = 'Расклад ещё обрабатывается' },
          onRetry: () => { if (isCurrent()) loadingMessage.value = 'Проверяем расклад' },
        },
      )
      if (isCurrent()) applyOutcome(result, owner)
    } catch (error) {
      if (!isCurrent()) return
      state.value = error instanceof TelegramReadingStillProcessingError ? 'processing' : 'unknown'
      message.value = state.value === 'processing'
        ? 'Расклад ещё обрабатывается. Можно вернуться к нему позже.'
        : 'Не удалось подтвердить результат. Проверьте его позже.'
    } finally {
      if (active === controller) {
        active = undefined
        busy.value = false
      }
    }
  }

  function activateAccount() {
    active?.abort()
    active = undefined
    busy.value = false
    readyReset()
    const owner = telegram.user.value?.id
    if (!owner || !telegram.initData.value) return
    const storage = taroStorage()
    draft.value = readTelegramReadingDraft(storage, owner)
    readingId.value = draft.value?.readingId ?? storage.getItem('telegramReadingId') ?? ''
    showDraft(draft.value)
    if (readingId.value && !draft.value) {
      const layout = parseReadingDraftValue<TelegramReadingDraft['layout']>(storage.getItem('spread'))
      const cards = parseReadingDraftValue<TelegramReadingDraft['cards']>(storage.getItem('cards'))
      if (layout && Array.isArray(cards)) legacyDraft = { layout, cards, readingId: readingId.value }
    }
    if (readingId.value) void run(consumeTelegramReadingStart(owner, readingId.value))
    else message.value = 'Выберите расклад и карты в Mini App.'
  }

  function readyReset() {
    interpretation.value = null
    draft.value = null
    legacyDraft = null
    readingId.value = ''
    state.value = 'none'
    message.value = ''
    showDraft(null)
  }

  function retry() {
    const owner = telegram.user.value?.id
    if (active || !owner || !canRetry.value || !draft.value) return
    const { layout, cards } = draft.value
    draft.value = prepareTelegramReading(taroStorage(), owner, { layout, cards })
    readingId.value = draft.value.readingId
    if (consumeTelegramReadingStart(owner, readingId.value)) void run(true)
  }

  function resume() {
    if (canVerify.value && state.value !== 'insufficient_credit' && document.visibilityState === 'visible') void run(false)
  }

  watch([() => telegram.user.value?.id, telegram.initData], () => { if (enabled && !disposed) activateAccount() })
  onBeforeUnmount(() => {
    disposed = true
    active?.abort()
    if (enabled) {
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('pageshow', resume)
    }
  })

  return {
    message, busy, loadingMessage, ready, canVerify, canRetry, canContinue,
    verify: () => run(false), retry, continueReading: () => { if (canContinue.value) void run(true) },
    enable: () => {
      if (disposed) return
      enabled = true
      document.addEventListener('visibilitychange', resume)
      window.addEventListener('online', resume)
      window.addEventListener('pageshow', resume)
      activateAccount()
    },
  }
}
