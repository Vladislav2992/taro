<script setup lang="ts">
import { taroFetch, taroStorage } from '../utils/taro-client'
import type { ICard, ICardLayout } from '~~/shared/types'
import { findLayout } from '~~/shared/data/layout-catalog'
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
const starsModal = useTelegramStarsModal()
const needsCredit = ref(false)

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
    return { readingState, message: 'Не удалось сформировать расклад. Попробуйте начать новую попытку.' }
  }
  if (readingState === 'id_conflict') {
    return { readingState, message: 'Идентификатор расклада уже принадлежит другой попытке. Начните новый расклад.' }
  }
  if (readingState === 'insufficient_credit') {
    return { readingState, message: 'Для этого расклада нужен один кредит. Выбранные карты сохранены.' }
  }
  if (statusCode === 401) {
    return { readingState, message: 'Сеанс Telegram устарел. Закройте Mini App и снова откройте его из чата с ботом.' }
  }
  if (statusCode && statusCode < 500) {
    return { readingState, message: 'Не удалось отправить расклад. Проверьте данные и попробуйте снова.' }
  }

  return { readingState, message: 'Не удалось подтвердить результат. Идентификатор попытки сохранён; повторите позже.' }
}

async function requestTelegramReading() {
  if (isProcessingTelegramReading.value) return
  const initData = telegram.initData.value
  if (!telegram.isTelegram.value || !initData) {
    resultError.value = 'Откройте этот расклад через Telegram, чтобы подтвердить пользователя.'
    return
  }
  const readingId = getOrCreateTelegramReadingId(taroStorage(), () => crypto.randomUUID())
  loadingMessage.value = ''
  resultError.value = null
  try {
    isProcessingTelegramReading.value = true
    const result = await runWithTelegramStateRefreshOnError(
      () => requestTelegramReadingWithRecovery(
        () => taroFetch<{
          status: 'completed' | 'processing'
          interpretation?: string
          freeReadingsBalance?: number
          readingId?: string
          retryAfterMs?: number
        }>('/api/telegram/free-reading', {
          method: 'POST',
          headers: { 'x-telegram-init-data': initData },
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
    if (telegram.initData.value !== initData) return
    if (typeof result.interpretation !== 'string' || typeof result.freeReadingsBalance !== 'number') {
      throw new Error('Telegram reading response is incomplete')
    }
    taroStorage().removeItem('telegramReadingNeedsCredit')
    needsCredit.value = false
    interpretation.value = result.interpretation
    telegram.balance.value = result.freeReadingsBalance
    telegramResultReady.value = true
    void telegram.refreshReferralData()
  } catch (error: unknown) {
    if (telegram.initData.value !== initData) return
    const { readingState, message } = getTelegramReadingError(error)
    if (readingState === 'refunded' || readingState === 'id_conflict') {
      taroStorage().removeItem('telegramReadingId')
      taroStorage().removeItem('telegramReadingNeedsCredit')
      needsCredit.value = false
    }
    if (readingState === 'insufficient_credit') {
      needsCredit.value = true
      taroStorage().setItem('telegramReadingNeedsCredit', readingId)
    }
    resultError.value = message
  } finally {
    isProcessingTelegramReading.value = false
  }
}

onMounted(async () => {
  await telegram.waitForInitialization()
  loadingMessage.value = ''
  resetSelectedCards()
  const spread = taroStorage()?.getItem('spread')
  const cards = taroStorage()?.getItem('cards')
  const readingMode = taroStorage()?.getItem('readingMode')

  const savedSpread = safeJsonParse<ICardLayout | null>(spread, null)
  setCurrentSpread(findLayout(savedSpread?.id) ?? savedSpread)
  if (cards && typeof cards === 'string') {
    safeJsonParse<ICard[]>(cards, []).forEach((card: ICard) => setSelectedCard(card))
  }
  
  if (readingMode === 'telegram-free') {
    const readingId = taroStorage().getItem('telegramReadingId')
    if (readingId && taroStorage().getItem('telegramReadingNeedsCredit') === readingId) {
      needsCredit.value = true
      resultError.value = 'Выбранные карты сохранены. Продолжите, когда будет доступен кредит.'
    } else {
      await requestTelegramReading()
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
    const savedDevInterpretation = taroStorage().getItem('devInterpretation')
    if (savedDevInterpretation) {
      interpretation.value = savedDevInterpretation
    } else {
      await getInterpretation()
      resultError.value = devReadingError.value
      if (interpretation.value) taroStorage().setItem('devInterpretation', interpretation.value)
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
  <UiTextPreloader
    v-if="!interpretation && (!hasMounted || isLoading || isProcessingTelegramReading)"
    :message="loadingMessage || undefined"
  />
  <p v-else-if="resultError" class="mt-5 text-center" role="alert">{{ resultError }}</p>
  <div v-else-if="canOpenMiniApp" class="mt-5 text-center">
    <a v-if="miniAppUrl" :href="miniAppUrl" class="underline">Открыть Mini App в Telegram</a>
    <p v-else>Подробная интерпретация доступна в Telegram Mini App.</p>
  </div>
  <div v-if="needsCredit && telegram.isTelegram.value && telegram.user.value && !isProcessingTelegramReading" class="mt-3 text-center">
    <button
      v-if="telegram.balance.value !== null && telegram.balance.value > 0"
      type="button" class="app-button app-button--primary" @click="requestTelegramReading"
    >Продолжить расклад за 1 кредит</button>
    <button v-else type="button" class="app-button" @click="starsModal = true">Пополнить баланс</button>
  </div>
  <SpreadInterpretation v-if="interpretation" :content="interpretation" />
  <div v-if="interpretation" class="text-center">
    <NuxtLink to="/" class="flex items-center gap-3 justify-center opacity-50 hover:opacity-100 transition-opacity">
      <UiIconArrow class="rotate-180" />
      К раскладам
    </NuxtLink>
  </div>
  <TelegramCreditBalance v-if="telegramResultReady" class="mt-6" />
  <TelegramReferralShare
    v-if="telegramResultReady && interpretation && telegram.isTelegram.value && telegram.user.value"
    class="mx-auto mt-4 w-full max-w-md"
  />

  <Transition name="modal">
    <UiCardModal
      v-if="cardDetails"
      :card="cardDetails"
      :position-value="selectedCardPositionValue"
      @close="closeCardDescription"
    />
  </Transition>
</template>
