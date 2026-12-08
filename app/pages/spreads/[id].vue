<script setup lang="ts">
import { taroStorage } from '../../utils/taro-client'
import {
  parseReadingDraftValue, prepareTelegramReading, readTelegramReadingDraft, telegramPurchaseSelectionKey,
} from '../../utils/telegram-reading-draft'
import type { TelegramReadingSelection } from '../../utils/telegram-reading-draft'
import { onMounted, ref, computed } from 'vue'
import { storeToRefs } from 'pinia'
import { shuffleCards } from '~/composables/shuffleCards'
import type { ICard, IFanCard } from '~~/shared/types'
import { findLayout } from '~~/shared/data/layout-catalog'
definePageMeta({ key: (route) => route.path })

const route = useRoute()
const router = useRouter()
const spreadId = route.params.id
const telegram = useTelegram()
const starsModal = useTelegramStarsModal()

const currentSpread = findLayout(spreadId) ?? null
const devReadingEnabled = useState<boolean>('dev-reading-enabled')
const miniAppUrl = useState<string>('telegram-mini-app-url')
const { cards } = storeToRefs(useCardsStore())
const { setSelectedCard, resetSelectedCards } = useCurrentSpreadStore()
const { selectedCardsList } = storeToRefs(useCurrentSpreadStore())
const draftReady = ref(false)
const selectedCards = computed(() => draftReady.value ? selectedCardsList.value : [])

const { showCardDescription, closeCardDescription } = useCardDatailsModalStore()
const { cardDetails, selectedCardPosition } = storeToRefs(useCardDatailsModalStore())
const cardsFan = ref<IFanCard[]>([])
const isSubmitting = ref(false)
const readingError = ref(false)
const rulesOpen = ref(false)
const rulesButton = useTemplateRef<HTMLButtonElement>('rulesButton')
const rulesTitle = useTemplateRef<HTMLElement>('rulesTitle')

async function openRules() {
  rulesOpen.value = true
  await nextTick()
  rulesTitle.value?.closest('[role="dialog"]')?.querySelector('button')?.focus()
}

function closeRules() {
  rulesOpen.value = false
  rulesButton.value?.focus()
}

const selectedCardPositionValue = computed((): string => {
  if (typeof selectedCardPosition.value !== 'number' || !currentSpread) return ''

  return currentSpread.positions[selectedCardPosition.value]?.label ?? ''
})

const isComplete = computed((): boolean => {
  if (!currentSpread) return false
  return selectedCards.value.length >= currentSpread.cardsCount
})

const addToPlayground = (card: ICard) => {
  if (selectedCards.value.some((c) => c.id === card.id) || !currentSpread)
    return

  const index = cardsFan.value.findIndex((c) => c.id === card.id)
  if (index === -1 || !cardsFan.value[index]) return

  setSelectedCard(card)
  cardsFan.value[index].isAdded = true

  if (isComplete.value) cardsFan.value = []
}

const requestReading = async () => {
  if (isSubmitting.value || !currentSpread) return
  isSubmitting.value = true
  try {
    await telegram.waitForInitialization()
    if (telegram.isTelegram.value) {
      const owner = telegram.user.value?.id
      if (!telegram.initData.value || !owner) {
        readingError.value = true
        return
      }
      if (telegram.balance.value === 0) {
        taroStorage().setItem(telegramPurchaseSelectionKey(owner), JSON.stringify({ layout: currentSpread, cards: selectedCards.value }))
        starsModal.value = true
        return
      }
      taroStorage().removeItem(telegramPurchaseSelectionKey(owner))
      prepareTelegramReading(taroStorage(), owner, { layout: currentSpread, cards: selectedCards.value })
      await router.push('/result')
      return
    }
    if (devReadingEnabled.value) {
      taroStorage().setItem('spread', JSON.stringify(currentSpread))
      taroStorage().setItem('cards', JSON.stringify(selectedCards.value))
      await router.push('/result')
    }
  } catch {
    readingError.value = true
  }
  finally {
    isSubmitting.value = false
  }

}

function updateFan() {
  if (!currentSpread) return
  const selectedIds = new Set(selectedCards.value.map((card) => card.id))
  const remainingCards = cards.value.filter((card) => !selectedIds.has(card.id))
  cardsFan.value = selectedCards.value.length >= currentSpread.cardsCount
    ? []
    : shuffleCards(remainingCards).slice(0, Math.max(15, currentSpread.cardsCount - selectedCards.value.length))
}

watch(() => telegram.user.value?.id, (owner, previous) => {
  if (draftReady.value && previous && owner !== previous) {
    resetSelectedCards()
    updateFan()
  }
})

onMounted(async () => {
  if (!currentSpread) return

  await telegram.waitForInitialization()
  if (telegram.accountLoading.value) {
    await new Promise<void>((resolve) => {
      const stop = watch(telegram.accountLoading, (loading) => {
        if (loading) return
        stop()
        resolve()
      })
    })
  }
  const owner = telegram.user.value?.id
  const storage = taroStorage()
  const selection = owner && telegram.isTelegram.value
    ? route.query.resume === '1'
      ? readTelegramReadingDraft(storage, owner)
      : parseReadingDraftValue<TelegramReadingSelection>(storage.getItem(telegramPurchaseSelectionKey(owner)))
    : null
  resetSelectedCards()
  if (selection && selection.layout?.id === spreadId && Array.isArray(selection.cards)) {
    selection.cards.forEach((card) => setSelectedCard(card))
  }
  if (!telegram.isTelegram.value) storage.removeItem('devInterpretation')

  draftReady.value = true
  updateFan()
})

useSeoMeta({
  title: currentSpread?.name,
  description: currentSpread?.description,
})
</script>

<template>
  <div class="flex flex-col items-center gap-6 h-full w-full relative">
    <NuxtLink to="/" class="absolute rotate-180 left-0 opacity-50 hover:opacity-100 transition-opacity">
      <UiIconArrow />
    </NuxtLink>

    <h1 v-if="currentSpread" class="title text-2xl font-bold">
      {{ currentSpread.name }}
    </h1>

    <button
      v-if="currentSpread"
      ref="rulesButton"
      type="button"
      aria-label="Правила расклада"
      aria-haspopup="dialog"
      class="absolute right-0 cursor-pointer opacity-50 transition-opacity hover:opacity-100 focus-visible:opacity-100"
      @click="openRules"
    >
      <UiQuestionIcon class="rules-icon" aria-hidden="true" />
    </button>

    <SpreadPlaygroundArea
      v-if="currentSpread"
      :selected-cards="selectedCards"
      :spread="currentSpread"
      @card-click="showCardDescription" />
    <span v-if="currentSpread?.cardsCount" class="text-sm opacity-70">{{ selectedCards.length }}/{{ currentSpread?.cardsCount || 0 }}</span>

    <p v-if="!currentSpread" role="alert">Расклад не найден.</p>
    <UiAppPreloader
      v-else-if="isComplete && (!telegram.initialized.value || telegram.accountLoading.value)"
      message="Подключаемся к Telegram"
    />
    <p v-else-if="isComplete && telegram.isTelegram.value && !telegram.user.value" role="alert">
      {{ telegram.authError.value || 'Не удалось подтвердить аккаунт Telegram.' }}
    </p>
    <SpreadAgreements
      v-else-if="isComplete && (telegram.isTelegram.value || devReadingEnabled)"
      :disabled="isSubmitting || (telegram.isTelegram.value && telegram.balance.value === null)"
      :error="readingError"
      :telegram-free="telegram.isTelegram.value"
      :telegram-balance="telegram.balance.value"
      @request-reading="requestReading"
    />

    <div v-else-if="isComplete" class="text-center">
      <a v-if="miniAppUrl" :href="miniAppUrl" class="underline">Открыть Mini App в Telegram</a>
      <p v-else>Подробная интерпретация доступна в Telegram Mini App.</p>
    </div>
    <SpreadFan v-if="cardsFan.length" :cards="cardsFan" @add-to-playground="addToPlayground" />

    <Teleport to="body">
      <Transition name="modal">
        <UiAppModal
          v-if="rulesOpen"
          labelledby="spread-rules-title"
          @close="closeRules"
          @keydown.esc.stop.prevent="closeRules"
          @keydown.tab.prevent
        >
          <div class="space-y-3 text-center">
            <h2 id="spread-rules-title" ref="rulesTitle" class="text-xl">Правила расклада</h2>
            <p>Выберите карты из веера, и они займут свои позиции в раскладе.</p>
            <p>Коснитесь открытой карты, чтобы узнать её значение.</p>
          </div>
        </UiAppModal>
      </Transition>
    </Teleport>

    <Transition name="modal">
      <UiCardModal
        v-if="cardDetails"
        :card="cardDetails"
        :position-value="selectedCardPositionValue"
        @close="closeCardDescription" />
    </Transition>
  </div>
</template>

<style scoped>
.rules-icon {
  animation: rules-icon-turn 7s ease-in-out 7s infinite;
}

@keyframes rules-icon-turn {
  0% {
    transform: perspective(120px) rotateY(0deg);
  }
  10%, 100% {
    transform: perspective(120px) rotateY(360deg);
  }
}

@media (prefers-reduced-motion: reduce) {
  .rules-icon {
    animation: none;
  }
}
</style>
