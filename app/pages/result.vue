<script setup lang="ts">
import type { ICard, ICardLayout } from '~~/shared/types'
import {
  getConfirmedTelegramReadingState,
  getOrCreateTelegramReadingId,
  requestTelegramReadingWithRecovery,
  runWithTelegramStateRefreshOnError,
  TelegramReadingStillProcessingError,
} from '~/utils/telegram-reading-recovery'

const { isLoading, interpretation, generateInterpretation } = useInterpretation()
const { setSelectedCard, setCurrentSpread, resetSelectedCards } = useCurrentSpreadStore()
const { selectedCardsList, currentSpread } = storeToRefs(useCurrentSpreadStore())
const { showCardDescription, closeCardDescription } = useCardDatailsModalStore()
const { cardDetails, selectedCardPosition } = storeToRefs(useCardDatailsModalStore())
const isPayed = ref<boolean>(false)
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
  resetSelectedCards()
  const spread = localStorage?.getItem('spread')
  const cards = localStorage?.getItem('cards')
  const cachedInterpretation = localStorage?.getItem('interpretation')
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
            { onProcessing: () => { isProcessingTelegramReading.value = true } },
          ),
          telegram.refreshAccount,
        )
        isProcessingTelegramReading.value = false
        if (typeof result.interpretation !== 'string' || typeof result.freeReadingsBalance !== 'number') {
          throw new Error('Telegram reading response is incomplete')
        }
        interpretation.value = result.interpretation
        telegram.balance.value = result.freeReadingsBalance
        await telegram.refreshReferralData()
        isPayed.value = true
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

  if (cachedInterpretation) {
    interpretation.value = cachedInterpretation
    isPayed.value = true
    hasMounted.value = true
    return
  }

  await getInterpretation()

  // if (paymentId) {
  //   try {
  //     const res = await $fetch(`/api/check-payment?id=${paymentId}`)
  //     if (res?.paid) {
  //       isPayed.value = true
  //       await getInterpretation()
  //     }
  //   } catch {
  //     resultError.value = 'Не удалось проверить оплату. Проверьте интернет-соединение или детали платежа.'
  //   }
  // }
  hasMounted.value = true
})

watch(
  interpretation,
  (val) => {
    if (typeof val === 'string' && val.trim()) {
      localStorage?.setItem('interpretation', val)
    }
  },
  { immediate: true }
)
</script>

<template>
  <SpreadPlaygroundArea
    :selected-cards="selectedCardsList"
    :spread="currentSpread"
    @card-click="showCardDescription"
  />
  <div v-if="isProcessingTelegramReading && !interpretation" class="mt-5 text-center">
    Расклад формируется или восстанавливается. Не закрывайте Mini App.
  </div>
  <div v-else-if="!isPayed && (resultError || hasMounted)" class="mt-5 text-center">
    {{ resultError || (telegram.isTelegram.value ? 'Не удалось сформировать бесплатный расклад.' : 'Что-то пошло не так. Проверьте интернет-соединение или детали платежа.') }}
  </div>
  <div v-if="!interpretation && isPayed" class="mt-5 text-center">Формируем ответ, это займет немного времени</div>
  <TextPreloader v-if="isLoading" />
  <SpreadInterpretation v-if="interpretation" :content="interpretation" />

  <Transition name="modal">
    <CardModal
      v-if="cardDetails"
      :card="cardDetails"
      :position-value="selectedCardPositionValue"
      @close="closeCardDescription"
    />
  </Transition>
</template>
