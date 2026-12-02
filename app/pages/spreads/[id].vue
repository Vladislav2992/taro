<script setup lang="ts">
import { onMounted, ref, computed } from 'vue'
import { storeToRefs } from 'pinia'
import { shuffleCards } from '~/composables/shuffleCards'
import type { ICard, IFanCard } from '~~/shared/types'
// import type { Payment } from '@a2seven/yoo-checkout'
const route = useRoute()
const router = useRouter()
const spreadId = route.params.id
const telegram = useTelegram()

const { fetchLayouts } = useCardsLayout()
const { cards } = storeToRefs(useCardsStore())
const { setSelectedCard, setCurrentSpread, resetSelectedCards  } = useCurrentSpreadStore()
const { selectedCardsList: selectedCards, currentSpread } = storeToRefs(useCurrentSpreadStore())

const { showCardDescription, closeCardDescription } = useCardDatailsModalStore()
const { cardDetails, selectedCardPosition } = storeToRefs(useCardDatailsModalStore())
const cardsFan = ref<IFanCard[]>([])
const isPayBtnDisabled = ref(false)
const isPaymentError = ref(false)

const selectedCardPositionValue = computed((): string => {
  if (typeof selectedCardPosition.value !== 'number' || !currentSpread.value) return ''

  return currentSpread.value?.positions?.[selectedCardPosition.value]?.label ?? ''  
})

const isComplete = computed((): boolean => {
  if (!currentSpread.value) return false
  return selectedCards.value.length >= currentSpread.value.cardsCount
})

const addToPlayground = (card: ICard) => {
  if (selectedCards.value.some((c) => c.id === card.id) || !currentSpread.value)
    return

  const index = cardsFan.value.findIndex((c) => c.id === card.id)
  if (index === -1 || !cardsFan.value[index]) return

  setSelectedCard(card)
  cardsFan.value[index].isAdded = true

  if (isComplete.value) cardsFan.value = []
}

const paySpread = async () => {
  isPayBtnDisabled.value = true
  try {
    await telegram.waitForInitialization()
    localStorage.setItem('spread', JSON.stringify(currentSpread.value))
    localStorage.setItem('cards', JSON.stringify(selectedCards.value))

    if (telegram.isTelegram.value) {
      if (!telegram.initData.value) {
        isPaymentError.value = true
        return
      }
      localStorage.setItem('readingMode', 'telegram-free')
      await router.push('/result')
      return
    }
    localStorage.removeItem('readingMode')
    router.push('/result')
    // const res: Payment = await $fetch('/api/create-payment', {
    //   method: 'POST',
    //   body: {
    //     amount: '249.00',
    //     description: currentSpread.value?.description,
    //   }
    // })
    // if (!res) return
    // isPaymentError.value = false
    // localStorage.setItem('paymentId', res?.id)
    // window.location.href = res?.confirmation?.confirmation_url || '/'
  } catch {
    isPaymentError.value = true
  }
  finally {
    isPayBtnDisabled.value = false
  }

}

onMounted(async () => {
  let savedSpreadId: string | undefined
  try {
    const savedSpread = localStorage.getItem('spread')
    savedSpreadId = savedSpread ? JSON.parse(savedSpread)?.id : undefined
  } catch {
    savedSpreadId = undefined
  }
  const shouldResume = telegram.isTelegram.value
    && localStorage.getItem('telegramResumeSpread') === '1'
    && String(savedSpreadId) === String(spreadId)
  localStorage.removeItem('telegramResumeSpread')
  if (shouldResume) {
    try {
      const cards = JSON.parse(localStorage.getItem('cards') ?? '[]') as ICard[]
      resetSelectedCards()
      cards.forEach((card) => setSelectedCard(card))
    } catch {
      resetSelectedCards()
    }
  } else {
    resetSelectedCards()
    for (const key of ['spread', 'cards', 'paymentId', 'interpretation', 'readingMode', 'telegramReadingId']) {
      localStorage.removeItem(key)
    }
  }

  const data = await fetchLayouts(`id=${spreadId}`)
  setCurrentSpread(data[0])
  const selectedIds = new Set(selectedCards.value.map((card) => card.id))
  const remainingCards = cards.value.filter((card) => !selectedIds.has(card.id))
  cardsFan.value = selectedCards.value.length >= (currentSpread.value?.cardsCount ?? 0)
    ? []
    : shuffleCards(remainingCards).slice(0, 15)
})

useSeoMeta({
  title: currentSpread.value?.name,
  description: currentSpread.value?.description,
})
</script>

<template>
  <div class="flex flex-col items-center gap-6 h-full w-full relative">
    <NuxtLink v-if="!telegram.isTelegram.value" to="/" class="absolute rotate-180 left-0 opacity-50 hover:opacity-100 transition-opacity">
      <IconArrow />
    </NuxtLink>

    <h1 v-if="currentSpread" class="title text-2xl font-bold">
      {{ currentSpread.name }}
    </h1>

    <SpreadPlaygroundArea
      v-if="currentSpread"
      :selected-cards="selectedCards"
      :spread="currentSpread"
      @card-click="showCardDescription" />
    <span v-if="currentSpread?.cardsCount" class="text-sm opacity-70">{{ selectedCards.length }}/{{ currentSpread?.cardsCount || 0 }}</span>

    <SpreadAgreements
      v-if="isComplete"
      :disabled="isPayBtnDisabled || (telegram.isTelegram.value && telegram.balance.value === 0)"
      :error="isPaymentError"
      :telegram-free="telegram.isTelegram.value"
      :telegram-balance="telegram.balance.value"
      @pay-spread="paySpread"
    />

    <div v-else class="text-center">
      Выберите карты из веера и они займут свои позиции в раскладе<br>
      Коснитесь открытой карты, чтобы узнать её значение.
    </div>

    <SpreadFan v-if="cardsFan.length" :cards="cardsFan" @add-to-playground="addToPlayground" />

    <Transition name="modal">
      <CardModal
        v-if="cardDetails"
        :card="cardDetails"
        :position-value="selectedCardPositionValue"
        @close="closeCardDescription" />
    </Transition>
  </div>
</template>
