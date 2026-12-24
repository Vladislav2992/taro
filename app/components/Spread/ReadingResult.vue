<script setup lang="ts">
const { t, layoutText } = useArcanumLocale()
import type { ICardLayout } from '~~/shared/types'
import type { ReadingResultCard } from '~/utils/reading-result-cards'

const props = defineProps<{
  spread: ICardLayout | null
  title?: string | null
  cards: readonly ReadingResultCard[]
  interpretation?: string | null
  showEmptyBoard?: boolean
}>()

function positionText(entry: ReadingResultCard) {
  return (props.spread && layoutText(props.spread).positions.find(p => p.index === entry.position)?.label)
    || entry.positionLabel
}
const selected = shallowRef<ReadingResultCard>()
watch(() => props.cards, () => { selected.value = undefined })

const layoutCards = computed(() => {
  const spread = props.spread
  if (!spread) return null
  const positions = new Map(props.cards.map((entry) => [entry.position, entry]))
  const slots = spread.positions.map((entry, index) => positions.get(entry.index ?? index + 1))
  return slots.filter(Boolean).length === props.cards.length ? slots : null
})
const fallbackCards = computed(() => layoutCards.value ? props.cards.filter(({ card }) => !card) : props.cards)
</script>

<template>
  <header class="relative mb-4 flex min-h-10 items-center justify-center px-12 text-center">
    <slot name="back" />
    <h1 class="title wrap-anywhere">{{ (spread && layoutText(spread).name) || title || t('tarot') }}</h1>
  </header>
  <SpreadPlaygroundArea
    v-if="layoutCards || (showEmptyBoard && !cards.length)"
    :spread="spread"
    :selected-cards="layoutCards?.map((entry) => entry?.card ?? null) ?? []"
    @card-click="(_, index) => selected = layoutCards?.[index]"
  />
  <ul v-if="fallbackCards.length" :aria-label="t('drawn')" class="mt-4 flex flex-wrap justify-center gap-4">
    <li v-for="entry in fallbackCards" :key="entry.position" class="flex max-w-36 flex-col items-center gap-2 text-center text-sm">
      <UiCardItem
        v-if="entry.card"
        :card="entry.card"
        :class="['opened', { reversed: entry.card.isReversed }]"
        revealed
        @action="selected = entry"
      />
      <span v-else>
        {{ t('missingCard', { id: entry.cardId }) }}
        <span v-if="entry.isReversed !== null">({{ entry.isReversed ? t('inverted') : t('upright') }})</span>
      </span>
      <span v-if="entry.positionLabel" class="text-white/75">{{ positionText(entry) }}</span>
    </li>
  </ul>
  <slot name="status" />
  <SpreadInterpretation v-if="interpretation" :content="interpretation" />
  <slot name="footer" />
  <Transition name="modal">
    <UiCardModal
      v-if="selected?.card"
      :card="selected.card"
      :position-value="positionText(selected)"
      @close="selected = undefined"
    />
  </Transition>
</template>
