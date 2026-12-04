<script setup lang="ts">
const message = ref('')
let timer: ReturnType<typeof setTimeout> | undefined

function dismiss() {
  clearTimeout(timer)
  message.value = ''
}

function show(text: string) {
  dismiss()
  message.value = text
  timer = setTimeout(dismiss, 3000)
}

onUnmounted(dismiss)
defineExpose({ show, dismiss })
</script>

<template>
  <ClientOnly>
    <Teleport to="body">
      <div class="toast-region" role="status" aria-atomic="true">
        <Transition name="toast">
          <div v-if="message" class="toast-message">{{ message }}</div>
        </Transition>
      </div>
    </Teleport>
  </ClientOnly>
</template>

<style scoped lang="sass">
@use '~/assets/css/vars' as vars

.toast-region
  --toast-bottom: calc(1rem + max(env(safe-area-inset-bottom, 0px), var(--tg-content-safe-area-inset-bottom, 0px)))
  position: fixed
  inset-inline: 1rem
  bottom: var(--toast-bottom)
  z-index: 80
  display: flex
  justify-content: center
  pointer-events: none

.toast-message
  border: 1px solid rgb(255 255 255 / .25)
  border-radius: 1rem
  padding: .625rem 1rem
  background: vars.$bg-main
  color: vars.$primary
  box-shadow: 0 .25rem 1rem rgb(0 0 0 / .25)
  font-size: .875rem
  text-align: center

.toast-enter-active,
.toast-leave-active
  transition: transform .25s ease, opacity .25s ease

.toast-enter-from,
.toast-leave-to
  transform: translateY(calc(100% + var(--toast-bottom)))
  opacity: 0

@media (prefers-reduced-motion: reduce)
  .toast-enter-active,
  .toast-leave-active
    transition: none
</style>
