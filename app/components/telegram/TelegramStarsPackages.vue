<script setup lang="ts">
const telegram = useTelegram()
const {
  opened, owner, packages, order, attempt, phase, catalogError, restoreError, error, hint, delayed, balancePending,
  canStart, canResume, canReset, needsWarning, restore, checkStatus, purchase, retryBalance,
  recentOrders, choosingPackage, separatePurchase, invoiceOpen, choosePackage, reviewOrder,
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
  if (phase.value === 'catalog') return 'Загружаем пакеты и заказы'
  if (phase.value === 'creating') return 'Готовим счёт Telegram'
  if (phase.value === 'polling') return 'Ждём подтверждения платежа'
  if (phase.value === 'checking') return 'Проверяем заказ'
  if (phase.value === 'balance') return 'Обновляем баланс'
  if (invoiceOpen.value) return 'Счёт открыт в Telegram'
  return ''
})

const otherOrders = computed(() => recentOrders.value.filter((item) =>
  item.orderId !== order.value?.orderId && ['pending', 'checkout_approved', 'paid', 'refund_pending', 'refunded'].includes(item.status)))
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
            <p v-if="owner && telegram.balance.value !== null" class="text-center text-sm opacity-80">
              Доступно раскладов: <strong>{{ telegram.balance.value }}</strong>
            </p>
            <UiAppPreloader v-if="loadingMessage" :message="loadingMessage" />
            <UiAppPreloader v-else-if="telegram.accountLoading.value" message="Подключаемся к Telegram" />
            <div v-else-if="!owner" class="space-y-2 text-center">
              <p role="alert">Не удалось подтвердить аккаунт Telegram.</p>
              <button type="button" class="app-button" @click="telegram.refreshAccount">Повторить вход</button>
            </div>

            <template v-if="owner">
              <p v-if="error" class="text-sm" role="alert">{{ error }}</p>
              <div v-if="attempt" class="space-y-3">
                <p v-if="order?.status === 'paid'" role="status">Оплата подтверждена. На покупку начислено кредитов: {{ order.credits }}.</p>
                <p v-else-if="order?.status === 'expired'" role="status">Срок заказа истёк. Можно начать новую покупку.</p>
                <p v-else-if="order?.status === 'refunded'" role="status">Stars возвращены. Неиспользованные расклады из этого пакета сняты с баланса.</p>
                <p v-else-if="order?.status === 'refund_pending'" role="status">Возврат обрабатывается. Расклады из этого пакета временно недоступны.</p>
                <p v-else-if="hint === 'failed' && order?.status !== 'checkout_approved'" role="status">
                  Telegram сообщил об ошибке оплаты. {{ canResume ? 'Можно попробовать снова.' : 'Проверьте состояние заказа.' }}
                </p>
                <p v-else-if="order?.status === 'checkout_approved' || delayed || hint === 'paid' || hint === 'pending'" role="status">
                  Подтверждение ещё не получено. Проверьте статус позже.
                </p>
                <p v-else-if="hint === 'cancelled'" role="status">Счёт закрыт. Можно проверить заказ или продолжить оплату.</p>
                <p v-else-if="attempt.invoiceOpened" role="status">Счёт уже открывался. Проверьте состояние заказа.</p>
                <p v-else-if="!phase" role="status">Покупка сохранена. Можно продолжить с тем же заказом.</p>
                <p v-if="balancePending && !phase" class="text-sm" role="status">Баланс пока не удалось обновить.</p>
                <div class="flex flex-wrap gap-2">
                  <button v-if="canResume" type="button" class="app-button" @click="purchase(attempt.packageId)">
                    Попробовать снова
                  </button>
                  <button
                    v-if="attempt.orderId && !canReset" type="button"
                    class="app-button" :disabled="!!phase || invoiceOpen" @click="checkStatus()"
                  >Проверить состояние заказа</button>
                  <button v-if="balancePending && !phase" type="button" class="app-button" @click="retryBalance">
                    Обновить баланс
                  </button>
                  <button v-if="!choosingPackage" type="button" class="app-button" @click="choosePackage">
                    Выбрать другой пакет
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
                    <span class="flex flex-col items-baseline justify-between gap-x-3">
                      <strong>{{ item.title }}</strong>
                      <span class="block text-sm opacity-80">{{ item.description }}</span>
                    </span>
                    <span class="whitespace-nowrap flex items-center gap-2 ml-auto">
                      {{ item.amountXtr }}
                      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="1" stroke-linecap="round" stroke-linejoin="round" class="lucide lucide-star preview-icon"><path d="M11.525 2.295a.53.53 0 0 1 .95 0l2.31 4.679a2.12 2.12 0 0 0 1.595 1.16l5.166.756a.53.53 0 0 1 .294.904l-3.736 3.638a2.12 2.12 0 0 0-.611 1.878l.882 5.14a.53.53 0 0 1-.771.56l-4.618-2.428a2.12 2.12 0 0 0-1.973 0L6.396 21.01a.53.53 0 0 1-.77-.56l.881-5.139a2.12 2.12 0 0 0-.611-1.879L2.16 9.795a.53.53 0 0 1 .294-.906l5.165-.755a2.12 2.12 0 0 0 1.597-1.16z"/>
                      </svg>
                    </span>
                  </button>
                </li>
              </ul>
              <details v-if="otherOrders.length" class="text-sm">
                <summary>Другие заказы</summary>
                <ul class="mt-2 space-y-2">
                  <li v-for="item in otherOrders" :key="item.orderId">
                    <button type="button" class="app-button" :disabled="!!phase || invoiceOpen" @click="reviewOrder(item)">
                      {{ item.credits }} кредитов · {{ item.amountXtr }} Stars · {{ item.orderId.slice(-8) }}
                      {{ item.status === 'paid' ? '· оплачен' : '' }}
                      {{ item.status === 'refunded' ? '· возвращён' : '' }}
                      {{ item.status === 'refund_pending' ? '· возврат обрабатывается' : '' }}
                    </button>
                  </li>
                </ul>
              </details>
              <details class="text-sm">
                <summary>Поддержка платежей</summary>
                <p class="mt-2">Отправьте <code>/paysupport</code> в чате с ботом Taro.</p>
                <p v-if="order" class="break-all">Номер заказа {{ order.orderId }}</p>
              </details>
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
