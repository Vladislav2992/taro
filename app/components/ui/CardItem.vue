<script setup lang="ts">
const { t, cardText } = useArcanumLocale()
import type { ICard } from '~~/shared/types'

const props = defineProps<{
  card: ICard
  revealed?: boolean
}>()
const display = computed(() => cardText(props.card))
const emit = defineEmits<{
  action: [card: ICard]
}>()
</script>

<template>
  <button type="button" class="card" :aria-label="revealed ? display.name : t('pick')" @click="emit('action', card)">
    <div class="card-inner">
      <div class="card-front">
        <img src="~/assets/img/back.avif" :alt="t('back')" >
      </div>
      <div class="card-back">
        <img :src="display.imageUrl" :alt="display.name">
      </div>
    </div>
  </button>
</template>
