<script setup lang="ts">
const { t } = useArcanumLocale()
defineProps<{ labelledby?: string }>()
const emit = defineEmits<{
  close: []
}>()
const handleBackdropClick = (event: MouseEvent) => {
  if ((event.target as HTMLElement).classList.contains('overlay')) {
    emit('close')
  }
}
</script>
<template>
  <div
    class="modal-backdrop fixed inset-0 flex items-center justify-center z-50"
    @click="handleBackdropClick"
  >
    <div class="overlay" />
    <div
      :role="labelledby ? 'dialog' : undefined"
      :aria-modal="labelledby ? true : undefined"
      :aria-labelledby="labelledby"
      class="modal-window relative bg-[#c07d7e96] rounded-lg p-6 pt-14 max-w-md w-full mx-4 transition-[scale] z-[1]"
    >
      <button
        type="button"
        :aria-label="t('close')"
        class="absolute top-2 right-3"
        @click="emit('close')"
      >
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="1"
          stroke-linecap="round"
          stroke-linejoin="round"
          class="lucide lucide-x preview-icon"
        >
          <path d="M18 6 6 18" />
          <path d="m6 6 12 12" />
        </svg>
      </button>

      <div class="modal-content overflow-y-auto">
        <div class="">
          <slot />
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="sass" scoped>
.modal-backdrop
    padding: env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)
.modal-content
    max-height: min(80dvh, calc(100dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom) - 5rem))
.overlay
    position: absolute
    top: 0
    left: 0
    width: 100%
    height: 100%
    background: #433a40f0
.modal-enter-active,
.modal-leave-active
  transition: opacity .2s, z-index 0s

.modal-enter-from,
.modal-leave-to
  opacity: 0
</style>
