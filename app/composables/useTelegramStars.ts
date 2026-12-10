import { taroFetch, taroStorage } from '../utils/taro-client'
import { computed, onScopeDispose, ref, watch } from 'vue'
import type { TelegramInvoiceStatus, TelegramWebApp } from './useTelegram'

interface StarsPackage {
  packageId: string
  title: string
  description: string
  credits: number
  amountXtr: number
  currency: 'XTR'
}

interface StarsOrder {
  orderId: string
  packageId: string
  credits: number
  amountXtr: number
  status: 'pending' | 'checkout_approved' | 'paid' | 'expired' | 'refund_pending' | 'refunded'
  invoiceUrl: string | null
  expiresAt?: string
}

interface StarsAttempt {
  packageId: string
  requestKey?: string
  orderId?: string
  invoiceOpened?: boolean
}

const api = '/api/telegram/stars'
const pollInterval = 2_000
const pollBudget = 20_000
const invoiceBudget = 120_000
const pendingStatuses = new Set(['pending', 'checkout_approved', 'refund_pending'])
const storageKey = (owner: string) => `taro:stars:${owner}`

function getInvoiceSdk() {
  const sdk = (window as Window & { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp
  return typeof sdk?.openInvoice === 'function' ? sdk : undefined
}

export function useTelegramStarsModal() {
  return useState('telegram-stars-modal-open', () => false)
}

export function useTelegramStarsHistoryState() {
  return useState('telegram-stars-history', () => ({ revision: 0, requestedOrderId: null as string | null }))
}

function loadAttempt(owner: string): StarsAttempt | null {
  try {
    const value = JSON.parse(taroStorage().getItem(storageKey(owner)) ?? 'null')
    if (!value || typeof value.packageId !== 'string'
      || (!value.orderId && !value.requestKey)
      || (value.orderId !== undefined && typeof value.orderId !== 'string')
      || (value.requestKey !== undefined && typeof value.requestKey !== 'string')) return null
    return value
  } catch {
    return null
  }
}

function delay(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason)
      return
    }
    const abort = () => {
      clearTimeout(timer)
      reject(signal.reason)
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort)
      resolve()
    }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

// The app-level dialog mounts this workflow once. Other screens only open the dialog.
export function useTelegramStars() {
  const telegram = useTelegram()
  const opened = useTelegramStarsModal()
  const history = useTelegramStarsHistoryState()
  const packages = ref<StarsPackage[]>([])
  const recentOrders = ref<StarsOrder[]>([])
  const choosingPackage = ref(false)
  const separatePurchase = ref(false)
  const invoiceOpen = ref(false)
  const order = ref<StarsOrder | null>(null)
  const attempt = ref<StarsAttempt | null>(null)
  const phase = ref<'catalog' | 'creating' | 'checking' | 'polling' | 'balance' | null>(null)
  const catalogError = ref(false)
  const restoreError = ref(false)
  const error = ref('')
  const hint = ref<TelegramInvoiceStatus | null>(null)
  const delayed = ref(false)
  const balancePending = ref(false)
  const restored = ref(false)
  let operation: AbortController | undefined
  let invoiceCallback: symbol | undefined
  let invoiceTimer: ReturnType<typeof setTimeout> | undefined
  let checkAfterCallback = false
  const seenFinancialStatus = new Map<string, StarsOrder['status']>()

  function hasNewFinancialStatus(value: StarsOrder) {
    if (!['paid', 'refund_pending', 'refunded'].includes(value.status)
      || seenFinancialStatus.get(value.orderId) === value.status) return false
    seenFinancialStatus.set(value.orderId, value.status)
    return true
  }

  const owner = computed(() => telegram.isTelegram.value && telegram.initData.value ? telegram.user.value?.id : undefined)
  const canStart = computed(() => Boolean(owner.value && restored.value && !phase.value && !invoiceOpen.value
    && (!attempt.value || choosingPackage.value)))
  const canResume = computed(() => Boolean(attempt.value && !phase.value && !invoiceOpen.value
    && ((!order.value && attempt.value.requestKey && !attempt.value.orderId)
      || (order.value?.status === 'pending' && !attempt.value.invoiceOpened))))
  const canReset = computed(() => Boolean(!phase.value && order.value
    && ['paid', 'expired', 'refunded'].includes(order.value.status)))
  const needsWarning = computed(() => Boolean(restoreError.value || attempt.value?.invoiceOpened && !canReset.value
    || recentOrders.value.some((item) => item.orderId !== order.value?.orderId && pendingStatuses.has(item.status))))

  function trace(event: string, details: Record<string, string> = {}) {
    if (import.meta.dev) console.debug('[stars checkout]', { event, ...details })
  }

  function clearInvoice() {
    clearTimeout(invoiceTimer)
    invoiceCallback = undefined
    invoiceOpen.value = false
  }

  function stop() {
    operation?.abort()
    operation = undefined
    phase.value = null
  }

  function save(value: StarsAttempt | null, userId: string) {
    if (value) taroStorage().setItem(storageKey(userId), JSON.stringify(value))
    else taroStorage().removeItem(storageKey(userId))
    attempt.value = value
  }

  function run(initial: NonNullable<typeof phase.value>, work: (session: {
    userId: string
    signal: AbortSignal
    request: <T extends object>(path: string, options?: { method: 'POST'; body: { packageId: string; requestKey: string } }, signal?: AbortSignal) => Promise<T>
  }) => Promise<void>, allowClosed = false) {
    const userId = owner.value
    if (!userId || (!opened.value && !allowClosed) || operation) return
    const controller = new AbortController()
    const initData = telegram.initData.value
    operation = controller
    phase.value = initial
    error.value = ''
    const request = async <T extends object>(path: string, options?: { method: 'POST'; body: { packageId: string; requestKey: string } }, signal = controller.signal) => {
      const data = await taroFetch<T>(`${api}${path}`, {
        ...options, signal, timeout: 10_000, retry: 0, headers: { 'x-telegram-init-data': initData },
      })
      controller.signal.throwIfAborted()
      signal.throwIfAborted()
      return data as T
    }
    return work({ userId, signal: controller.signal, request }).catch(() => {
      if (!controller.signal.aborted) error.value = 'Не удалось завершить запрос. Можно повторить проверку или вернуться позже.'
    }).finally(() => {
      if (operation === controller) {
        phase.value = null
        operation = undefined
        flushInvoiceCheck()
      }
    })
  }

  function flushInvoiceCheck() {
    if (operation || !checkAfterCallback) return
    checkAfterCallback = false
    if (order.value?.status === 'pending' || order.value?.status === 'checkout_approved') {
      void checkStatus(opened.value && hint.value !== 'cancelled')
    }
  }

  async function refreshBalance(signal: AbortSignal) {
    phase.value = 'balance'
    const refreshed = await telegram.refreshAccount()
    signal.throwIfAborted()
    balancePending.value = !refreshed
  }

  async function acceptOrder(value: StarsOrder, signal: AbortSignal, updateBalance = true) {
    if (recentOrders.value.find((item) => item.orderId === value.orderId)?.status !== value.status) {
      history.value.revision++
    }
    order.value = value
    recentOrders.value = [value, ...recentOrders.value.filter((item) => item.orderId !== value.orderId)]
    trace('server_status', { orderId: value.orderId, status: value.status })
    const changed = hasNewFinancialStatus(value)
    if (changed) {
      delayed.value = false
      balancePending.value = true
      if (updateBalance) await refreshBalance(signal)
    }
    return changed
  }

  function restore() {
    return run('catalog', async ({ userId, request, signal }) => {
      catalogError.value = false
      restoreError.value = false
      restored.value = false
      try {
        packages.value = await request<StarsPackage[]>('/packages')
        catalogError.value = !packages.value.length
      } catch {
        signal.throwIfAborted()
        packages.value = []
        catalogError.value = true
      }
      try {
        const recent = await request<StarsOrder[]>('/orders')
        if (recent.some((item) => recentOrders.value.find((previous) => previous.orderId === item.orderId)?.status !== item.status)) {
          history.value.revision++
        }
        recentOrders.value = recent
        const pending = recent.find((item) => pendingStatuses.has(item.status))
        let current = attempt.value
        let value = current?.orderId ? recent.find((item) => item.orderId === current?.orderId) : undefined
        if (current?.orderId && !value) {
          try {
            value = await request<StarsOrder>(`/orders/${encodeURIComponent(current.orderId)}`)
          } catch (error) {
            signal.throwIfAborted()
            const response = error as { statusCode?: number; data?: { statusMessage?: string } } | null
            const missing = response?.statusCode === 404 && response.data?.statusMessage === 'Telegram Stars order not found'
            const invalid = response?.statusCode === 400 && response.data?.statusMessage === 'Invalid Stars order ID'
            if (!missing && !invalid) throw error
            save(null, userId)
            order.value = null
            current = null
          }
        }
        const requested = history.value.requestedOrderId
        if (requested && current?.orderId !== requested && (!current || current.orderId)) {
          value = recent.find((item) => item.orderId === requested)
            ?? await request<StarsOrder>(`/orders/${encodeURIComponent(requested)}`)
          current = null
        }
        history.value.requestedOrderId = null
        if (!current && !value) value = pending
        let balanceChanged = false
        if (value) {
          if (!current) save({ packageId: value.packageId, orderId: value.orderId, invoiceOpened: true }, userId)
          balanceChanged = await acceptOrder(value, signal, false)
        }
        const updated = recent.filter((item) => item.orderId !== value?.orderId).filter(hasNewFinancialStatus)
        if (balanceChanged || updated.length) {
          balancePending.value = true
          await refreshBalance(signal)
        }
        restored.value = true
      } catch {
        signal.throwIfAborted()
        restoreError.value = true
      }
    })
  }

  function checkStatus(poll = false) {
    const id = attempt.value?.orderId
    if (!id) return
    return run(poll ? 'polling' : 'checking', async ({ userId, request, signal }) => {
      trace('status_check_started', { orderId: id, mode: poll ? 'polling' : 'single' })
      let reason = 'completed'
      let observedPending = false
      delayed.value = false
      const budget = new AbortController()
      const timer = poll ? setTimeout(() => budget.abort(), pollBudget) : undefined
      const cancel = () => budget.abort(signal.reason)
      if (poll) signal.addEventListener('abort', cancel, { once: true })
      const deadline = poll ? budget.signal : signal
      try {
        while (!deadline.aborted) {
          const value = await request<StarsOrder>(`/orders/${encodeURIComponent(id)}`, undefined, deadline)
          observedPending = value.status === 'pending'
          await acceptOrder(value, signal)
          if (value.status !== 'pending' && value.status !== 'checkout_approved') return
          if (hint.value === 'cancelled' && value.status === 'pending' && attempt.value) {
            save({ ...attempt.value, invoiceOpened: false }, userId)
            return
          }
          if (!poll || hint.value === 'cancelled') break
          await delay(pollInterval, deadline)
        }
      } catch (failure) {
        reason = signal.aborted ? 'aborted' : deadline.aborted ? 'deadline' : 'request_error'
        if (!deadline.aborted || signal.aborted) throw failure
      } finally {
        if (reason === 'completed' && budget.signal.aborted) reason = 'deadline'
        trace('status_check_finished', { orderId: id, reason })
        clearTimeout(timer)
        signal.removeEventListener('abort', cancel)
      }
      if (hint.value === 'failed' && observedPending && order.value?.status === 'pending' && attempt.value) {
        // A timeout of the request itself is ambiguous. Confirm a fresh pending
        // status before allowing a retry after a failed invoice callback.
        const value = await request<StarsOrder>(`/orders/${encodeURIComponent(id)}`)
        await acceptOrder(value, signal)
        if (value.status === 'pending') {
          save({ ...attempt.value, invoiceOpened: false }, userId)
          return
        }
      }
      delayed.value = hint.value !== 'cancelled' || order.value?.status === 'checkout_approved'
    }, true)
  }

  function showInvoice(value: StarsOrder, userId: string) {
    if (value.status !== 'pending' || !value.invoiceUrl || !attempt.value || attempt.value.invoiceOpened) return
    const sdk = getInvoiceSdk()
    let url: URL | undefined
    try { url = new URL(value.invoiceUrl) } catch { /* Treat a malformed link as unavailable. */ }
    if (!sdk?.openInvoice || !url || url.origin !== 'https://t.me' || url.username || url.password || url.pathname === '/') {
      error.value = 'Не удалось открыть счёт. Обновите Telegram и попробуйте снова.'
      return
    }
    save({ ...attempt.value, invoiceOpened: true, orderId: value.orderId }, userId)
    const callback = Symbol()
    invoiceCallback = callback
    invoiceOpen.value = true
    hint.value = null
    delayed.value = false
    const finish = (status: TelegramInvoiceStatus, event: string) => {
      if (owner.value !== userId || attempt.value?.orderId !== value.orderId || invoiceCallback !== callback) return
      clearInvoice()
      trace(event, { orderId: value.orderId, status })
      hint.value = status
      checkAfterCallback = true
      flushInvoiceCheck()
    }
    invoiceTimer = setTimeout(() => finish('pending', 'invoice_callback_timeout'), invoiceBudget)
    try {
      trace('invoice_open', { orderId: value.orderId })
      sdk.openInvoice(url.href, (status) => {
        const result = status === 'paid' || status === 'cancelled' || status === 'failed' ? status : 'pending'
        finish(result, 'invoice_callback')
      })
    } catch {
      clearInvoice()
      trace('invoice_open_error', { orderId: value.orderId })
      error.value = 'Не удалось открыть счёт. Проверьте состояние заказа.'
    }
  }

  function purchase(packageId: string) {
    const reuse = canResume.value && attempt.value?.packageId === packageId
    if (!(reuse || (canStart.value && (!needsWarning.value || separatePurchase.value)))) return
    if (!getInvoiceSdk()) {
      error.value = 'Не удалось открыть счёт. Обновите Telegram и попробуйте снова.'
      return
    }
    return run('creating', async ({ userId, request, signal }) => {
      let current = reuse ? attempt.value : null
      choosingPackage.value = false
      separatePurchase.value = false
      trace('purchase_started', { packageId, mode: reuse ? 'retry' : 'new' })
      if (!current) {
        current = { packageId, requestKey: crypto.randomUUID() }
        save(current, userId)
        order.value = null
        hint.value = null
        delayed.value = false
      }
      const value = current.requestKey
        ? await request<StarsOrder>('/orders', { method: 'POST', body: { packageId, requestKey: current.requestKey } })
        : await request<StarsOrder>(`/orders/${encodeURIComponent(current.orderId!)}`)
      save({ ...current, orderId: value.orderId }, userId)
      await acceptOrder(value, signal)
      signal.throwIfAborted()
      showInvoice(value, userId)
    })
  }

  function choosePackage() {
    choosingPackage.value = true
    separatePurchase.value = false
  }

  watch([owner, telegram.initData], ([userId]) => {
    stop()
    clearInvoice()
    seenFinancialStatus.clear()
    recentOrders.value = []
    choosingPackage.value = false
    separatePurchase.value = false
    checkAfterCallback = false
    attempt.value = userId ? loadAttempt(userId) : null
    order.value = null
    packages.value = []
    hint.value = null
    delayed.value = false
    error.value = ''
    catalogError.value = false
    restoreError.value = false
    balancePending.value = false
    restored.value = false
    if (opened.value && userId) void restore()
  }, { immediate: true, flush: 'sync' })
  watch(opened, (visible) => {
    stop()
    choosingPackage.value = false
    separatePurchase.value = false
    if (visible) void restore()
    else {
      history.value.requestedOrderId = null
      flushInvoiceCheck()
    }
  }, { flush: 'sync' })
  onScopeDispose(() => {
    clearInvoice()
    stop()
  })

  return {
    opened, owner, packages, order, attempt, phase, catalogError, restoreError, error, hint, delayed,
    balancePending, canStart, canResume, canReset, needsWarning, restore, checkStatus, purchase,
    recentOrders, choosingPackage, separatePurchase, invoiceOpen, choosePackage,
    retryBalance: () => run('balance', ({ signal }) => refreshBalance(signal)),
  }
}
