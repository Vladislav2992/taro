<script setup lang="ts">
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
        <div class="modal-backdrop fixed inset-0 flex items-center justify-center z-50" @click="handleBackdropClick">
            <div class="overlay" />
            <div
                :role="labelledby ? 'dialog' : undefined"
                :aria-modal="labelledby ? true : undefined"
                :aria-labelledby="labelledby"
                class="modal-window relative bg-[#c07d7e96] rounded-lg p-6 pt-12 max-w-md w-full mx-4 transition-[scale] z-[1]">
                <button type="button" aria-label="Закрыть окно" class="absolute top-3 right-5 text-2xl ml-auto cursor-pointer" @click="emit('close')">
                    &times;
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
  transition: opacity .2s

.modal-enter-from,
.modal-leave-to
  opacity: 0
</style>
