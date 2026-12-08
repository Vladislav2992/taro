<script setup lang="ts">
import { storeToRefs } from 'pinia'
import { taroStorage } from '../utils/taro-client'
import type { ICard, ICardLayout } from '~~/shared/types'
import { findLayout } from '~~/shared/data/layout-catalog'
import type { TelegramReadingDraft } from '../utils/telegram-reading-draft'
import { useTelegramResultReading } from '../composables/useTelegramResultReading'

const { isLoading, interpretation, error: devReadingError, generateInterpretation } = useInterpretation()
const { setSelectedCard, setCurrentSpread, resetSelectedCards } = useCurrentSpreadStore()
const { selectedCardsList, currentSpread } = storeToRefs(useCurrentSpreadStore())
const { showCardDescription, closeCardDescription } = useCardDatailsModalStore()
const { cardDetails, selectedCardPosition } = storeToRefs(useCardDatailsModalStore())

const devReadingEnabled = useState<boolean>('dev-reading-enabled')
const miniAppUrl = useState<string>('telegram-mini-app-url')
const canOpenMiniApp = ref(false)

const resultError = ref<string | null>(null)

const telegram = useTelegram()
const starsModal = useTelegramStarsModal()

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

function showTelegramDraft(draft: TelegramReadingDraft | null) {
  resetSelectedCards()
  setCurrentSpread(draft ? findLayout(draft.layout.id) ?? draft.layout : null)
  draft?.cards.forEach((card) => setSelectedCard(card))
}

const reading = useTelegramResultReading(interpretation, showTelegramDraft)

onMounted(async () => {
  await telegram.waitForInitialization()
  if (telegram.isTelegram.value) {
    reading.enable()
    hasMounted.value = true
    return
  }
  if (!import.meta.client) return
  resetSelectedCards()
  const spread = taroStorage()?.getItem('spread')
  const cards = taroStorage()?.getItem('cards')

  const savedSpread = safeJsonParse<ICardLayout | null>(spread, null)
  setCurrentSpread(findLayout(savedSpread?.id) ?? savedSpread)
  if (cards && typeof cards === 'string') {
    safeJsonParse<ICard[]>(cards, []).forEach((card: ICard) => setSelectedCard(card))
  }
  if (!devReadingEnabled.value) {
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
    v-if="!interpretation && (!hasMounted || isLoading || reading.busy.value || telegram.accountLoading.value)"
    :message="reading.loadingMessage.value || undefined"
  />
  <p v-else-if="reading.message.value || resultError" class="mt-5 text-center" role="status">{{ reading.message.value || resultError }}</p>
  <p v-else-if="telegram.isTelegram.value && telegram.authError.value" class="mt-5 text-center" role="alert">
    {{ telegram.authError.value }}
  </p>
  <div v-else-if="canOpenMiniApp" class="mt-5 text-center">
    <a v-if="miniAppUrl" :href="miniAppUrl" class="underline">Открыть Mini App в Telegram</a>
    <p v-else>Подробная интерпретация доступна в Telegram Mini App.</p>
  </div>
  <div v-if="telegram.user.value && !reading.busy.value && !reading.ready.value" class="mt-3 flex flex-wrap justify-center gap-2">
    <button v-if="reading.canVerify.value" type="button" class="app-button" @click="reading.verify">Проверить результат</button>
    <button
      v-if="reading.canRetry.value" :disabled="(telegram.balance.value ?? 0) < 1"
      type="button" class="app-button app-button--primary" @click="reading.retry"
    >Попробовать снова</button>
    <button
      v-if="reading.canContinue.value && (telegram.balance.value ?? 0) > 0"
      type="button" class="app-button app-button--primary" @click="reading.continueReading"
    >Начать генерацию за 1 кредит</button>
    <button
      v-if="(reading.canRetry.value || reading.canContinue.value) && telegram.balance.value === 0"
      type="button" class="app-button" @click="starsModal = true"
    >Пополнить баланс</button>
    <NuxtLink to="/" class="app-button">К раскладам</NuxtLink>
  </div>
  <SpreadInterpretation v-if="interpretation" :content="interpretation" />
  <div v-if="interpretation" class="text-center">
    <NuxtLink to="/" class="flex items-center gap-3 justify-center opacity-50 hover:opacity-100 transition-opacity">
      <UiIconArrow class="rotate-180" />
      К раскладам
    </NuxtLink>
  </div>
  <TelegramCreditBalance v-if="reading.ready.value" class="mt-6" />
  <TelegramReferralShare
    v-if="reading.ready.value && interpretation && telegram.isTelegram.value && telegram.user.value"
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
