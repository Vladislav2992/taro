<script setup lang="ts">
import { useCardsLayout } from '~/stores/cardsLayouts'
import { storeToRefs } from 'pinia'
import { onMounted, ref } from 'vue'
import type { ICardLayout } from '~~/shared/types'

const layoutStore = useCardsLayout()
const { layouts, isLoading } = storeToRefs(layoutStore)
const { fetchLayouts } = layoutStore
const currentSpread = ref<ICardLayout | null>(null)
const focusedSpread = ref<string | null>(null)
const initialLoadFinished = ref(false)

const choiseSpread = (spread: ICardLayout) => {
  currentSpread.value = spread
  focusedSpread.value = spread.id
}

onMounted(async () => {
  try {
    await fetchLayouts()
  } finally {
    initialLoadFinished.value = true
  }
})
</script>

<template>
  <div class="">
    <div class="flex items-center justify-center gap-2 mb-8">
      <img src="/cards/fool.avif" alt="" class="preview-card">
      <img src="/cards/empress.avif" alt="" class="preview-card">
      <img src="/cards/hierophant.avif" alt="" class="preview-card">
    </div>

    <h1 class="title uppercase font-bold text-3xl text-center mb-6">Раскрой тайны своего пути <br>Спроси у карт</h1>

    <p class="text-center mb-5">
      Выберите расклад, чтобы начать путешествие к самопознанию.
    </p>
    <div class="flex flex-wrap justify-center gap-2 mb-5">
      <UiTextPreloader v-if="!initialLoadFinished || isLoading" message="Загружаем расклады" />
      <p v-else-if="!layouts.length" class="text-center" role="alert">Расклады недоступны. Попробуйте обновить страницу.</p>
      <button
        v-for="layout in layouts"
        v-else
        :key="layout.id"
        type="button"
        :aria-pressed="layout.id === focusedSpread"
        :class="['btn', { focused : layout.id === focusedSpread }]"
        @click="choiseSpread(layout)"
      >
        {{ layout.name }}
      </button>
    </div>

    <div v-if="currentSpread" class="description">
      <div class="mb-5 text-center">
        {{ currentSpread.description }}
      </div>
      <NuxtLink 
        :to="`spreads/${currentSpread.id}`"
        class="flex items-center justify-center gap-2 opacity-50 hover:opacity-100 transition-opacity"
        >
        Начать <UiIconArrow />
      </NuxtLink>
    </div>
  </div>
</template>

<style lang="sass" scoped>
@use '~/assets/css/vars' as *
.preview-card
  position: relative
  height: clamp(100px, 12vw, 120px)
  aspect-ratio: 1 / 1.6
  position: relative
  border-radius: 5px
  box-shadow: -4px 4px 4px rgba(0, 0, 0, .1)
  &:nth-child(1)
    z-index: 3
    transform: rotate(-30deg) translate(25px, 30px)
    // animation: first-card 3s infinite
  &:nth-child(2)
    z-index: 2
  &:nth-child(3)
    z-index: 1
    transform: rotate(30deg) translate(-25px, 30px)
    // animation: second-card 3s infinite
@keyframes first-card
  0% 
    transform: rotate(-30deg) translate(36px, 36px)
  50% 
    transform: none
  75%
    transform: translate(100%, 0)
  100%
    transform: rotate(-30deg) translate(36px, 36px)
@keyframes second-card
  0% 
    transform: rotate(30deg) translate(-34px, 37px)
  50% 
    transform: none
  75%
    transform: translate(-100%, 0)
  100%
    transform: rotate(30deg) translate(-34px, 37px)
</style>
