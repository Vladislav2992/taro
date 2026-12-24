<script setup lang="ts">
import { findCard } from '~~/shared/utils/localized-catalog'
const { t, layoutText, locale } = useArcanumLocale()
const previews = computed(() => [0, 3, 5].map(id => findCard(id, locale.value)!))
import { ref } from 'vue'
import type { ICardLayout } from '~~/shared/types'
import { layouts } from '~~/shared/data/layout-catalog'

const currentSpread = ref<ICardLayout | null>(null)
const focusedSpread = ref<string | null>(null)

const choiseSpread = (spread: ICardLayout) => {
  currentSpread.value = spread
  focusedSpread.value = spread.id
}

</script>

<template>
  <div class="mb-4">
    <div class="flex items-center justify-center gap-2 mb-8">
      <img v-for="card in previews" :key="card.id" :src="card.imageUrl" alt="" class="preview-card">
    </div>

    <h1 class="title uppercase font-bold text-3xl text-center mb-6">{{ t('headline') }} <br>{{ t('tagline') }}</h1>

    <p class="text-center mb-5">
      {{ t('choose') }}
    </p>
    <div class="flex flex-wrap justify-center gap-2 mb-5">
      <button
        v-for="layout in layouts"
        :key="layout.id"
        type="button"
        :aria-pressed="layout.id === focusedSpread"
        :class="['spread-option', { focused : layout.id === focusedSpread }]"
        @click="choiseSpread(layout)"
      >
        {{ layoutText(layout).name }}
      </button>
    </div>

    <div v-if="currentSpread" class="description">
      <div class="mb-5 text-center">
        {{ layoutText(currentSpread).description }}
      </div>
      <NuxtLink 
        :to="`/spreads/${currentSpread.id}`"
        class="flex items-center justify-center gap-2 opacity-50 hover:opacity-100 transition-opacity"
        >
        {{ t('start') }} <UiIconArrow />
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
