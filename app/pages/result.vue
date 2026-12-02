<script setup lang="ts">
import type { ICard, ICardLayout } from '~~/shared/types'
import {
  getConfirmedTelegramReadingState,
  getOrCreateTelegramReadingId,
  requestTelegramReadingWithRecovery,
  runWithTelegramStateRefreshOnError,
  TelegramReadingStillProcessingError,
} from '~/utils/telegram-reading-recovery'

const { isLoading, interpretation, error: devReadingError, generateInterpretation } = useInterpretation()
const { setSelectedCard, setCurrentSpread, resetSelectedCards } = useCurrentSpreadStore()
const { selectedCardsList, currentSpread } = storeToRefs(useCurrentSpreadStore())
const { showCardDescription, closeCardDescription } = useCardDatailsModalStore()
const { cardDetails, selectedCardPosition } = storeToRefs(useCardDatailsModalStore())
const telegramResultReady = ref(false)
const devReadingEnabled = useState<boolean>('dev-reading-enabled')
const miniAppUrl = useState<string>('telegram-mini-app-url')
const canOpenMiniApp = ref(false)
const loadingMessage = ref('Подключаемся к Telegram')
const resultError = ref<string | null>(null)
const isProcessingTelegramReading = ref(false)
const telegram = useTelegram()

const selectedCardPositionValue = computed((): string => {
  if (typeof selectedCardPosition.value !== 'number' || !currentSpread.value) return ''
  return currentSpread.value?.positions?.[selectedCardPosition.value]?.label ?? ''
})

const getInterpretation = async () => {
  if (!selectedCardsList?.value || !currentSpread?.value) return
  await generateInterpretation(
    selectedCardsList.value,
    currentSpread.value,
    'Что означает этот расклад?'
  )
}

const hasMounted = ref(false)

const safeJsonParse = <T,>(value: string | null, fallback: T): T => {
  try {
    return value ? (JSON.parse(value) as T) : fallback
  } catch {
    return fallback
  }
}

const getTelegramReadingError = (error: unknown) => {
  const statusCode = (error as { statusCode?: number; status?: number })?.statusCode
    ?? (error as { status?: number })?.status
  const readingState = getConfirmedTelegramReadingState(error)

  if (error instanceof TelegramReadingStillProcessingError) {
    return { readingState, message: 'Расклад ещё обрабатывается. Попытка сохранена; откройте этот экран позже, чтобы получить результат.' }
  }
  if (readingState === 'refunded') {
    return { readingState, message: 'Не удалось сформировать расклад. Бесплатный кредит возвращён, начните новую попытку.' }
  }
  if (readingState === 'id_conflict') {
    return { readingState, message: 'Идентификатор расклада уже принадлежит другой попытке. Начните новый расклад.' }
  }
  if (statusCode === 409) {
    return { readingState, message: 'Бесплатные расклады закончились.' }
  }
  if (statusCode === 401) {
    return { readingState, message: 'Сеанс Telegram устарел. Закройте Mini App и снова откройте его из чата с ботом.' }
  }
  if (statusCode && statusCode < 500) {
    return { readingState, message: 'Не удалось отправить расклад. Проверьте данные и попробуйте снова.' }
  }

  return { readingState, message: 'Не удалось подтвердить результат. Идентификатор попытки сохранён; повторите позже.' }
}

onMounted(async () => {
  await telegram.waitForInitialization()
  loadingMessage.value = ''
  resetSelectedCards()
  const spread = localStorage?.getItem('spread')
  const cards = localStorage?.getItem('cards')
  const readingMode = localStorage?.getItem('readingMode')

  if (spread) {
    const savedSpread = safeJsonParse<ICardLayout | null>(spread, null)
    if (savedSpread) setCurrentSpread(savedSpread)
  }
  if (cards && typeof cards === 'string') {
    safeJsonParse<ICard[]>(cards, []).forEach((card: ICard) => setSelectedCard(card))
  }
  
  if (readingMode === 'telegram-free') {
    if (!telegram.isTelegram.value || !telegram.initData.value) {
      resultError.value = 'Откройте этот расклад через Telegram, чтобы подтвердить пользователя.'
    } else {
      try {
        const readingId = getOrCreateTelegramReadingId(localStorage, () => crypto.randomUUID())
        isProcessingTelegramReading.value = true
        const result = await runWithTelegramStateRefreshOnError(
          () => requestTelegramReadingWithRecovery(
            () => $fetch<{
              status: 'completed' | 'processing'
              interpretation?: string
              freeReadingsBalance?: number
              readingId?: string
              retryAfterMs?: number
            }>('/api/telegram/free-reading', {
              method: 'POST',
              headers: { 'x-telegram-init-data': telegram.initData.value },
              body: {
                cards: selectedCardsList.value,
                layout: currentSpread.value,
                question: 'Что означает этот расклад?',
                readingId,
              },
            }),
            { onProcessing: () => { loadingMessage.value = 'Восстанавливаем расклад' } },
          ),
          telegram.refreshAccount,
        )
        isProcessingTelegramReading.value = false
        if (typeof result.interpretation !== 'string' || typeof result.freeReadingsBalance !== 'number') {
          throw new Error('Telegram reading response is incomplete')
        }
        interpretation.value = result.interpretation
        telegram.balance.value = result.freeReadingsBalance
        telegramResultReady.value = true
        void telegram.refreshReferralData()
      } catch (error: unknown) {
        isProcessingTelegramReading.value = false
        const { readingState, message } = getTelegramReadingError(error)
        if (readingState === 'refunded' || readingState === 'id_conflict') {
          localStorage.removeItem('telegramReadingId')
        }
        resultError.value = message
      }
    }
    hasMounted.value = true
    return
  }

  if (telegram.isTelegram.value) {
    resultError.value = 'Выберите расклад и карты в Mini App.'
  } else if (!devReadingEnabled.value) {
    canOpenMiniApp.value = true
  } else if (!currentSpread.value || !selectedCardsList.value.length) {
    resultError.value = 'Сначала выберите расклад и карты.'
  } else {
    const savedDevInterpretation = localStorage.getItem('devInterpretation')
    if (savedDevInterpretation) {
      interpretation.value = savedDevInterpretation
    } else {
      await getInterpretation()
      resultError.value = devReadingError.value
      if (interpretation.value) localStorage.setItem('devInterpretation', interpretation.value)
    }
  }
  hasMounted.value = true
})
</script>

<template>
  <SpreadPlaygroundArea
    :selected-cards="selectedCardsList"
    :spread="currentSpread"
    @card-click="showCardDescription"
  />
  <TextPreloader
    v-if="!interpretation && (!hasMounted || isLoading || isProcessingTelegramReading)"
    :message="loadingMessage || undefined"
  />
  <p v-else-if="resultError" class="mt-5 text-center" role="alert">{{ resultError }}</p>
  <div v-else-if="canOpenMiniApp" class="mt-5 text-center">
    <a v-if="miniAppUrl" :href="miniAppUrl" class="underline">Открыть Mini App в Telegram</a>
    <p v-else>Подробная интерпретация доступна в Telegram Mini App.</p>
  </div>
  <SpreadInterpretation v-if="interpretation" :content="interpretation" />
  <section
    v-if="telegramResultReady && interpretation && telegram.isTelegram.value && telegram.user.value"
    class="mx-auto mt-8 w-full max-w-xl rounded-2xl border border-primary/40 p-5"
  >
    <TelegramReferralShare />
  </section>

  <Transition name="modal">
    <CardModal
      v-if="cardDetails"
      :card="cardDetails"
      :position-value="selectedCardPositionValue"
      @close="closeCardDescription"
    />
  </Transition>
</template>
