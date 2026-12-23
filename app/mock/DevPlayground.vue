<script setup lang="ts">
const { t } = useArcanumLocale()
import { mockBackend, mockBackButtonVisible, mockInvoice, mockTelegramBackButton } from './session'
import { mockPrefix } from './backend'
import type { MockInvoiceStatus, MockRefundOutcome, MockSettings } from './backend'
import { taroStorage } from '../utils/taro-client'
import { readTelegramReadingDraft } from '../utils/telegram-reading-draft'

const telegram = useTelegram()
const route = useRoute()
const expanded = ref(false)
const initial = mockBackend.snapshot()
const settings = ref(initial.settings)
const balance = ref(initial.balance)
const saved = ref(false)
const refundOrders = ref(mockBackend.refundOrders())
const refundOrder = ref('')
const refundOutcome = ref<MockRefundOutcome>('confirmed')
const refundResult = ref('')
const readingNotice = ref('')
const selectors: { key: keyof Omit<MockSettings, 'delay'>; title: string; options: [string, string][] }[] = [
  { key: 'auth', title: 'Профиль', options: [['ok', 'Авторизован'], ['none', 'Без авторизации'], ['error', 'Ошибка авторизации']] },
  { key: 'referral', title: 'Приглашения', options: [['active', 'Есть приглашённые'], ['zero', 'Нет приглашённых'], ['error', 'Ошибка загрузки']] },
  { key: 'prices', title: 'Цены Stars', options: [['test', '1 / 1 / 1'], ['commercial', '150 / 390 / 990']] },
  { key: 'payment', title: 'Оплата', options: [['paid', 'Успех'], ['cancelled', 'Отмена'], ['failed', 'Ошибка'], ['pending', 'В обработке'], ['delayed', 'Позднее подтверждение'], ['lost-callback', 'Потеря callback после оплаты'], ['lost', 'Потеря ответа POST'], ['expired', 'Истёкший заказ'], ['balance-error', 'Ошибка обновления баланса'], ['refund_pending', 'Возврат в обработке'], ['refunded', 'Возвращён']] },
  { key: 'reading', title: 'Интерпретация', options: [
    ['normal', 'Успех'], ['short', 'Короткая'], ['long', 'Длинная'], ['slow', 'Длительная генерация'],
    ['lost-reservation', 'Ответ потерян после списания'], ['lost-result', 'Ответ потерян после сохранения'],
    ['error', 'Ошибка AI и компенсация'], ['crash', 'Авария до финализации'], ['expire', 'Ожидание истечения lease'],
    ['refund-reserved', 'Ошибка AI при возврате пакета'], ['refund-completed', 'Ошибка AI после возврата пакета'],
    ['status-error', 'Проверка статуса недоступна'], ['saved', 'Сохранённый результат'],
  ] },
  { key: 'network', title: 'Сеть', options: [['ok', 'Работает'], ['error', 'Ошибка запросов']] },
  { key: 'history', title: 'История раскладов', options: [
    ['saved', 'Сохранённые в mock'], ['empty', 'Пусто'], ['fixtures', '23 тестовых расклада'], ['error', 'Ошибка загрузки'],
  ] },
  { key: 'purchaseHistory', title: 'История покупок', options: [
    ['saved', 'Покупки в mock'], ['empty', 'Пусто'], ['fixtures', '23 тестовых заказа'], ['error', 'Ошибка загрузки'],
  ] },
]

function toggle() {
  if (!expanded.value) {
    const snapshot = mockBackend.snapshot()
    settings.value = snapshot.settings
    balance.value = snapshot.balance
    saved.value = false
    refundOrders.value = mockBackend.refundOrders()
  }
  expanded.value = !expanded.value
}

async function apply() {
  mockBackend.configure(settings.value, balance.value)
  telegram.setInitData('')
  telegram.setInitData('mock-session')
  await telegram.refreshAccount()
  saved.value = true
}

function reset() {
  for (const key of Object.keys(localStorage)) {
    if (key.startsWith(mockPrefix)) localStorage.removeItem(key)
  }
  mockBackend.reset()
  window.location.assign('/')
}

function finish(status?: MockInvoiceStatus) {
  const invoice = mockInvoice.value
  if (!invoice) return
  mockInvoice.value = undefined
  const result = status ?? mockBackend.confirmInvoice(invoice.url)
  if (status || mockBackend.snapshot().settings.payment !== 'lost-callback') invoice.callback(result)
}

async function simulateRefund() {
  refundResult.value = mockBackend.simulateRefund(refundOrder.value, refundOutcome.value)
  refundOrders.value = mockBackend.refundOrders()
  balance.value = mockBackend.snapshot().balance
  await telegram.refreshAccount()
}

function expireReading() {
  const draft = readTelegramReadingDraft(taroStorage(), 'dev-playground')
  readingNotice.value = draft && mockBackend.expireReading(draft.readingId)
    ? 'Срок попытки истёк. Нажмите «Проверить результат».'
    : 'Нет активной попытки для истечения срока.'
}
</script>

<template>
  <aside class="dev-playground fixed z-[60] text-sm" aria-label="Dev Playground">
    <form v-if="expanded" class="dev-panel mb-2 space-y-3 rounded-xl border border-primary p-4" @submit.prevent="apply">
      <h2 class="font-semibold">Dev Playground · Тестовый профиль</h2>
      <label v-for="selector in selectors" :key="selector.key" class="grid gap-1">
        {{ selector.title }}
        <select v-model="settings[selector.key]">
          <option v-for="[value, label] in selector.options" :key="value" :value="value">{{ label }}</option>
        </select>
      </label>
      <label class="grid gap-1">Баланс <input v-model.number="balance" type="number" min="0" step="1"></label>
      <div class="flex gap-2">
        <button v-for="value in [0, 1, 3, 10]" :key="value" type="button" class="app-button" @click="balance = value">{{ value }}</button>
      </div>
      <label class="grid gap-1">Задержка API, мс <input v-model.number="settings.delay" type="number" min="0" max="10000"></label>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="app-button" @click="settings.delay = 0">Быстро</button>
        <button type="button" class="app-button" @click="settings.delay = 1500">Медленно</button>
      </div>
      <div class="flex flex-wrap gap-2">
        <button type="submit" class="app-button">Применить</button>
        <button type="button" class="app-button" @click="reset">Сбросить моки</button>
      </div>
      <p v-if="saved" role="status">Настройки сохранены.</p>
      <div class="flex flex-wrap gap-2">
        <button type="button" class="app-button" @click="expireReading">Истечь срок попытки</button>
        <NuxtLink to="/result" class="app-button">Открыть экран результата</NuxtLink>
      </div>
      <p v-if="readingNotice" role="status">{{ readingNotice }}</p>
      <fieldset v-if="refundOrders.length" class="space-y-2 border-t pt-2">
        <legend>Тестовые возвраты</legend>
        <select v-model="refundOrder" aria-label="Заказ для тестового возврата">
          <option value="" disabled>Выберите заказ</option>
          <option v-for="item in refundOrders" :key="item.orderId" :value="item.orderId">
            {{ item.credits }} кр. · {{ item.status }} · {{ item.orderId.slice(-8) }}
          </option>
        </select>
        <select v-model="refundOutcome" aria-label="Исход тестового возврата">
          <option value="confirmed">Подтверждён</option>
          <option value="reserved">В обработке</option>
          <option value="rejected">Отказ с освобождением резерва</option>
          <option value="unknown">Потерян ответ</option>
          <option value="delayed">Позднее подтверждение</option>
          <option value="external">Внешний возврат остатка</option>
          <option value="duplicate">Повторное событие</option>
        </select>
        <button type="button" class="rounded border px-2" :disabled="!refundOrder" @click="simulateRefund">Смоделировать</button>
        <p v-if="refundResult" role="status">{{ refundResult }}</p>
      </fieldset>
    </form>
    <div class="flex justify-end gap-2">
      <NuxtLink v-if="route.path !== '/'" to="/" class="app-button bg-[#433a40]">{{ t('spreads') }}</NuxtLink>
      <button type="button" class="app-button bg-[#433a40]" :aria-expanded="expanded" @click="toggle">DEV</button>
    </div>
  </aside>
  <Teleport to="body">
    <button
      v-if="mockBackButtonVisible && !mockInvoice"
      type="button"
      class="app-button fixed top-3 right-3 z-[60] bg-[#433a40]"
      @click="mockTelegramBackButton.press"
    >
      Telegram Back
    </button>
    <div v-if="mockInvoice" class="mock-invoice">
      <UiAppModal labelledby="mock-invoice-title" @close="finish('cancelled')">
        <h2 id="mock-invoice-title" class="mb-3 font-semibold">Тестовый счёт</h2>
        <p class="mb-4">Это имитация. Stars и деньги не списываются.</p>
        <div class="flex flex-wrap gap-2">
          <button type="button" class="app-button" @click="finish()">Подтвердить имитацию</button>
          <button type="button" class="app-button" @click="finish('cancelled')">Отмена</button>
        </div>
      </UiAppModal>
    </div>
  </Teleport>
</template>

<style scoped lang="sass">
@use '~/assets/css/vars' as *
.dev-playground
  bottom: calc(.75rem + env(safe-area-inset-bottom))
  right: calc(.75rem + env(safe-area-inset-right))
  max-width: calc(100vw - 1.5rem - env(safe-area-inset-left) - env(safe-area-inset-right))
.dev-panel
  background: #433a40
  width: max-content
  max-width: 100%
  max-height: 75dvh
  overflow-y: auto
  :is(input, select)
    color: inherit
    background: #433a40
    border: 1px solid $primary
    border-radius: 4px
    max-width: 100%
    padding: 4px
.mock-invoice :deep(.modal-backdrop)
  z-index: 70
</style>
