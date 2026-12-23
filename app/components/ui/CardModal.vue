<script setup lang="ts">
const { t, cardText } = useArcanumLocale()
import type { ICard } from '~~/shared/types'

interface ICardModalProps {
  card: ICard | null
  positionValue: string
}

const props = defineProps<ICardModalProps>()
const display = computed(() => props.card && cardText(props.card))

const emit = defineEmits<{
  close: []
}>()
</script>

<template>
  <UiAppModal
    v-if="display"
   @click="emit('close')"
  >
    <div class="flex items-center justify-center max-w-1/2 mx-auto mb-4">
          <img
            :src="display.imageUrl"
            :alt="display.name"
            :class="['rounded-[10px]', { 'rotate-180': display.isReversed }]"
          >
        </div>
        <div class="">{{ t('position') }} {{ positionValue }}</div>
        <h2 class="text-xl font-bold">
          {{ display.name }} <i v-if="display.isReversed" class="">{{ t('reversed') }}</i>
        </h2>

        {{ !display.isReversed ? display.upright : display.reversed }}
  </UiAppModal>

</template>
