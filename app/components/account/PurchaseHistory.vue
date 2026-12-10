<script setup lang="ts">
import type { StarsHistoryOrder, StarsHistoryPage } from '~~/shared/types/telegram-stars-history'
import { taroFetch } from '~/utils/taro-client'

const props = defineProps<{ active: boolean }>()
const telegram = useTelegram()
const starsModal = useTelegramStarsModal()
const history = useTelegramStarsHistoryState()
const session = computed(() => import.meta.client && telegram.isTelegram.value && telegram.user.value
  ? telegram.initData.value : '')
const items = ref<StarsHistoryOrder[]>([])
const cursor = ref<string | null>(null)
const loading = ref(false)
const failed = ref<'initial' | 'next' | 'refresh'>()
const unauthorized = ref(false)
let controller: AbortController | undefined
let pagesLoaded = 0
let dirty = false

const labels = {
  pending: 'Ожидает оплаты',
  checkout_approved: 'Обрабатывается',
  paid: 'Оплачено',
  refund_pending: 'Возврат обрабатывается',
  refunded: 'Возвращено',
} satisfies Record<StarsHistoryOrder['status'], string>
const dateFormat = new Intl.DateTimeFormat('ru-RU', { dateStyle: 'long', timeStyle: 'short' })
const plurals = new Intl.PluralRules('ru-RU')

function creditLabel(credits: number) {
  const form = plurals.select(credits)
  return `${credits} ${form === 'one' ? 'расклад' : form === 'few' ? 'расклада' : 'раскладов'}`
}

function canCheck(order: StarsHistoryOrder) {
  return order.status === 'pending' || order.status === 'checkout_approved' || order.status === 'refund_pending'
}

function openPurchase(orderId: string | null = null) {
  history.value.requestedOrderId = orderId
  starsModal.value = true
}

async function load(mode: 'initial' | 'next' | 'refresh') {
  const signal = controller?.signal
  if (!signal || loading.value || unauthorized.value) return
  loading.value = true
  failed.value = undefined
  if (mode !== 'next') dirty = false

  const headers = { 'x-telegram-init-data': session.value }
  let after = mode === 'next' ? cursor.value : null
  const pages = mode === 'refresh' ? Math.max(1, pagesLoaded) : 1
  let loaded = 0
  const orders: StarsHistoryOrder[] = []
  try {
    do {
      const query = after ? `&cursor=${encodeURIComponent(after)}` : ''
      const page = await taroFetch<StarsHistoryPage>(`/api/telegram/stars/orders?view=history${query}`, {
        headers, signal, timeout: 10_000, retry: 0,
      })
      if (signal.aborted) return
      orders.push(...page.items)
      after = page.nextCursor
      loaded++
    } while (after && loaded < pages)
    items.value = mode === 'next' ? [...items.value, ...orders] : orders
    pagesLoaded = mode === 'next' ? pagesLoaded + loaded : loaded
    cursor.value = after
  } catch (error) {
    if (signal.aborted) return
    if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 401) {
      items.value = []
      cursor.value = null
      unauthorized.value = true
    } else {
      failed.value = mode
    }
  } finally {
    if (!signal.aborted) {
      loading.value = false
      if (dirty && props.active && !failed.value) void load('refresh')
    }
  }
}

watch(session, (auth, _, onCleanup) => {
  items.value = []
  cursor.value = null
  pagesLoaded = 0
  dirty = false
  unauthorized.value = false
  loading.value = false
  failed.value = undefined
  controller = auth ? new AbortController() : undefined
  const current = controller
  if (!current) return
  onCleanup(() => current.abort())
  void load('initial')
}, { immediate: true })

watch(() => history.value.revision, () => {
  dirty = true
  if (props.active) void load('refresh')
})
watch(() => props.active, (active) => {
  if (active && (dirty || items.value.some(canCheck))) void load('refresh')
})

onMounted(() => {
  const refreshActiveOrders = () => {
    if (props.active && !starsModal.value && !document.hidden && !failed.value && items.value.some(canCheck)) {
      void load('refresh')
    }
  }
  const timer = window.setInterval(refreshActiveOrders, 20_000)
  document.addEventListener('visibilitychange', refreshActiveOrders)
  onBeforeUnmount(() => {
    window.clearInterval(timer)
    document.removeEventListener('visibilitychange', refreshActiveOrders)
  })
})
</script>

<template>
  <div class="flex flex-col gap-4">
    <ClientOnly>
      <template #fallback>
        <p class="text-center" role="status">Загружаем покупки…</p>
      </template>
      <p v-if="!telegram.initialized.value || telegram.accountLoading.value || (loading && !items.length)" role="status">
        <UiAppPreloader />
      </p>
      <p v-else-if="!session || unauthorized" role="status">
        {{ telegram.authError.value || 'Откройте приложение из чата с ботом Taro в Telegram, чтобы увидеть покупки.' }}
      </p>
      <template v-else>
        <ul v-if="items.length" class="grid gap-3">
          <li v-for="order in items" :key="order.orderId" class="rounded-2xl bg-white/5 px-4 py-3">
            <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
              <h2 class="text-lg">{{ creditLabel(order.credits) }}</h2>
              <span class="inline-flex items-center gap-1.5 text-sm">
                {{ order.amountXtr }} <UiIconStars class="size-4" /><span class="sr-only">Stars</span>
              </span>
            </div>
            <div class="mt-1 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-sm text-white/75">
              <time :datetime="order.createdAt">{{ dateFormat.format(new Date(order.createdAt)) }}</time>
              <span>{{ labels[order.status] }}</span>
            </div>
            <button v-if="canCheck(order)" type="button" class="app-button mt-2" @click="openPurchase(order.orderId)">
              Открыть заказ
            </button>
          </li>
        </ul>
        <div v-else-if="!failed" class="rounded-2xl bg-white/5 p-4">
          <p class="mb-3">У вас пока нет покупок.</p>
          <button type="button" class="app-button app-button--primary" @click="openPurchase()">Приобрести расклады</button>
        </div>
        <div v-if="failed" class="flex flex-col items-start gap-2">
          <p role="alert">Не удалось загрузить покупки.</p>
          <button type="button" class="app-button" @click="load(failed)">Повторить</button>
        </div>
        <button v-else-if="cursor" type="button" class="app-button self-center" :disabled="loading" @click="load('next')">
          {{ loading ? 'Загружаем…' : 'Показать ещё' }}
        </button>
      </template>
    </ClientOnly>
  </div>
</template>
