<script setup lang="ts">
const telegram = useTelegram()
const {
  opened, owner, packages, order, attempt, phase, catalogError, restoreError, error, hint, delayed, balancePending,
  canStart, canResume, canReset, needsWarning, restore, checkStatus, purchase, retryBalance,
  choosingPackage, separatePurchase, invoiceOpen, choosePackage,
} = useTelegramStars()

const dialog = ref<HTMLElement>()
let previousFocus: HTMLElement | null = null
const close = () => { opened.value = false }

watch(opened, async (visible) => {
  if (visible) {
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    await nextTick()
    dialog.value?.querySelector<HTMLElement>('button')?.focus()
  } else {
    previousFocus?.focus()
    previousFocus = null
  }
})

function keepFocus(event: KeyboardEvent) {
  const buttons = Array.from(dialog.value?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? [])
  const edge = event.shiftKey ? buttons[0] : buttons.at(-1)
  if (edge && (document.activeElement === edge || !dialog.value?.contains(document.activeElement))) {
    event.preventDefault()
    const opposite = event.shiftKey ? buttons.at(-1) : buttons[0]
    opposite?.focus()
  }
}

const loadingMessage = computed(() => {
  if (phase.value === 'catalog') return 'Загружаем пакеты'
  if (phase.value === 'creating') return 'Готовим счёт Telegram'
  if (phase.value === 'polling') return 'Ждём подтверждения платежа'
  if (phase.value === 'checking') return 'Проверяем заказ'
  if (phase.value === 'balance') return 'Обновляем баланс'
  if (invoiceOpen.value) return 'Счёт открыт в Telegram'
  return ''
})

const paymentMessage = computed(() => {
  if (order.value?.status === 'paid') return 'Оплата подтверждена.'
  if (order.value?.status === 'expired') return 'Срок оплаты истёк.'
  if (order.value?.status === 'refund_pending') return 'Заказ обрабатывается.'
  if (order.value?.status === 'refunded') return ''
  if (hint.value === 'failed' && order.value?.status !== 'checkout_approved') {
    return canResume.value ? 'Не удалось оплатить. Можно попробовать снова.' : 'Не удалось оплатить. Проверьте состояние заказа.'
  }
  if (order.value?.status === 'checkout_approved' || delayed.value || hint.value === 'paid' || hint.value === 'pending') {
    return 'Подтверждение ещё не получено. Проверьте статус позже.'
  }
  if (hint.value === 'cancelled') return 'Счёт закрыт.'
  if (attempt.value?.invoiceOpened && !invoiceOpen.value) return 'Счёт уже открывался. Проверьте состояние заказа.'
  return !phase.value && canResume.value ? 'Можно продолжить оплату.' : ''
})
</script>

<template>
  <Teleport to="body">
    <Transition name="modal">
      <div
        v-if="opened && telegram.isTelegram.value"
        ref="dialog"
        class="stars-dialog"
        @keydown.esc.stop.prevent="close"
        @keydown.tab="keepFocus"
      >
        <UiAppModal labelledby="telegram-stars-title" @close="close">
          <div class="space-y-4">
            <h2 id="telegram-stars-title" class="text-center text-xl font-semibold">Пополнить баланс</h2>
            <UiAppPreloader v-if="loadingMessage" :message="loadingMessage" />
            <UiAppPreloader v-else-if="telegram.accountLoading.value" message="Подключаемся к Telegram" />
            <div v-else-if="!owner" class="space-y-2 text-center">
              <p role="alert">Не удалось подтвердить аккаунт Telegram.</p>
              <button type="button" class="app-button" @click="telegram.refreshAccount">Повторить вход</button>
            </div>

            <template v-if="owner">
              <ul v-if="(!attempt || choosingPackage) && !catalogError && packages.length" class="space-y-2">
                <li v-for="item in packages" :key="item.packageId">
                  <button
                    type="button" :disabled="!(canResume && attempt?.packageId === item.packageId) && (!canStart || (needsWarning && !separatePurchase))"
                    class="flex items-center gap-3 w-full rounded-xl border border-primary/40 px-4 py-3 text-left transition-colors hover:border-primary disabled:opacity-50"
                    @click="purchase(item.packageId)"
                  >
                    <svg width="26" height="39" viewBox="0 0 26 39" fill="none" xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink">
                      <rect width="26" height="39" rx="6" fill="#604A4F"/>
                      <rect x="0.5" y="0.5" width="25" height="38" rx="5.5" stroke="white" stroke-opacity="0.5"/>
                      <use xlink:href="#stroke0_495_28" fill="#604A4F"/>
                      <mask id="stroke1_495_28" fill="white">
                      <use xlink:href="#stroke0_495_28"/>
                      </mask>
                      <path d="M12.9998 12.0898C12.9998 12.0898 13.4087 15.9059 15.0012 17.4985C16.5937 19.091 20.4098 19.4998 20.4098 19.4998C20.4098 19.4998 16.5937 19.9087 15.0012 21.5012C13.4087 23.0937 12.9998 26.9098 12.9998 26.9098C12.9998 26.9098 12.591 23.0937 10.9985 21.5012C9.40595 19.9087 5.58984 19.4998 5.58984 19.4998C5.58984 19.4998 9.40595 19.091 10.9985 17.4985C12.591 15.9059 12.9998 12.0898 12.9998 12.0898Z" stroke-width="2" stroke="white" stroke-opacity="0.5" mask="url(#stroke1_495_28)"/>
                      <defs>
                      <path id="stroke0_495_28" d="M12.9998 12.0898C12.9998 12.0898 13.4087 15.9059 15.0012 17.4985C16.5937 19.091 20.4098 19.4998 20.4098 19.4998C20.4098 19.4998 16.5937 19.9087 15.0012 21.5012C13.4087 23.0937 12.9998 26.9098 12.9998 26.9098C12.9998 26.9098 12.591 23.0937 10.9985 21.5012C9.40595 19.9087 5.58984 19.4998 5.58984 19.4998C5.58984 19.4998 9.40595 19.091 10.9985 17.4985C12.591 15.9059 12.9998 12.0898 12.9998 12.0898Z"/>
                      </defs>
                    </svg>
                    <strong>{{ item.title }}</strong>
                    <span class="ml-auto flex flex-col items-end gap-0.5">
                      <span class="flex items-center gap-2 whitespace-nowrap">
                        {{ item.amountXtr }} <UiIconStars /><span class="sr-only">Stars</span>
                      </span>
                      <span class="text-xs opacity-80">Оплатить</span>
                    </span>
                  </button>
                </li>
              </ul>
              <p v-if="error" class="text-sm" role="alert">{{ error }}</p>
              <div v-if="attempt" class="space-y-3">
                <p v-if="paymentMessage && !choosingPackage" role="status">{{ paymentMessage }}</p>
                <p v-if="balancePending && !phase" class="text-sm" role="status">Баланс пока не удалось обновить.</p>
                <div class="flex flex-wrap gap-2">
                  <button v-if="canResume" type="button" class="app-button" @click="purchase(attempt.packageId)">
                    Продолжить оплату
                  </button>
                  <button
                    v-if="attempt.orderId && !canReset" type="button"
                    class="app-button" :disabled="!!phase || invoiceOpen" @click="checkStatus()"
                  >Проверить состояние заказа</button>
                  <button v-if="balancePending && !phase" type="button" class="app-button" @click="retryBalance">
                    Обновить баланс
                  </button>
                  <button v-if="!choosingPackage" type="button" class="app-button" @click="choosePackage">
                    К выбору пакета
                  </button>
                </div>
              </div>

              <div v-if="catalogError || restoreError" class="space-y-2">
                <p role="alert">{{ restoreError ? 'Не удалось проверить предыдущие покупки.' : 'Пакеты Stars сейчас недоступны.' }}</p>
                <button type="button" class="app-button" :disabled="!!phase" @click="restore">
                  Повторить загрузку
                </button>
              </div>

              <label v-if="(!attempt || choosingPackage) && needsWarning" class="flex items-start gap-2 text-sm">
                <input v-model="separatePurchase" type="checkbox">
                <span>Предыдущая оплата ещё может подтвердиться. Я хочу начать отдельную покупку и понимаю, что Stars могут списаться за оба заказа.</span>
              </label>              
            </template>
          </div>
        </UiAppModal>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped lang="sass">
.stars-dialog :deep(.modal-backdrop)
  padding-top: max(env(safe-area-inset-top, 0px), var(--tg-content-safe-area-inset-top, 0px))
  padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--tg-content-safe-area-inset-bottom, 0px))

.stars-dialog :deep(.modal-window > div)
  max-height: min(72vh, calc(100dvh - 6rem - var(--tg-content-safe-area-inset-top, 0px) - var(--tg-content-safe-area-inset-bottom, 0px)))
  overflow-y: auto
  overscroll-behavior: contain

.modal-enter-active, .modal-leave-active
  transition: opacity .2s

.modal-enter-from, .modal-leave-to
  opacity: 0
</style>
