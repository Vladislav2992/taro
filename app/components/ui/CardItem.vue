<script setup lang="ts">
import type { ICard } from '~~/shared/types'

defineProps<{
  card: ICard
  revealed?: boolean
}>()
const emit = defineEmits<{
  action: [card: ICard]
}>()
</script>

<template>
  <button type="button" class="card" :aria-label="revealed ? card.name : 'Выбрать карту'" @click="emit('action', card)">
    <div class="card-inner">
      <div class="card-front">
        <img src="~/assets/img/back.avif" alt="рубашка карты" >
      </div>
      <div class="card-back">
        <img :src="card.imageUrl" :alt="card.name">
      </div>
    </div>
  </button>
</template>
