import type { ICard } from '../../shared/types'
import { findLayout } from '../../shared/data/layout-catalog'
import { interpretation } from './fixtures'

export const mockPrefix = 'taro:mock:'
export const initialMockSettings = {
  auth: 'ok', referral: 'active', prices: 'test', payment: 'paid', reading: 'normal', network: 'ok', delay: 180,
}
export type MockSettings = typeof initialMockSettings
export type MockInvoiceStatus = 'paid' | 'cancelled' | 'failed' | 'pending'
export type MockRefundOutcome = 'confirmed' | 'reserved' | 'rejected' | 'unknown' | 'delayed' | 'external' | 'duplicate'
type OrderStatus = 'pending' | 'checkout_approved' | 'paid' | 'expired' | 'refund_pending' | 'refunded'
interface MockOrder {
  orderId: string
  requestKey: string
  packageId: string
  credits: number
  amountXtr: number
  currency: 'XTR'
  status: OrderStatus
  expiresAt: string
  settleAt?: number
  remaining?: number
  refundAt?: number
}
interface MockState {
  settings: MockSettings
  balance: number
  orders: MockOrder[]
  readings: Record<string, string>
  attempts: Record<string, MockReading>
}

interface MockReading {
  lease: number
  readyAt: number | null
  result: string
  mode: string
  orderId?: string
  failed?: 'generation_failed' | 'lease_expired'
  skipped?: boolean
}

function fail(statusCode: number, readingState?: string): never {
  throw Object.assign(new Error('Ответ тестового сервиса'), { statusCode, data: { readingState } })
}

function pause(ms: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  if (ms <= 0) return Promise.resolve()
  return new Promise<void>((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', cancel)
      resolve()
    }, ms)
    signal?.addEventListener('abort', cancel, { once: true })
  })
}

export function createMockBackend(storage: Pick<Storage, 'getItem' | 'setItem'>, now = Date.now) {
  const fresh = (): MockState => ({ settings: { ...initialMockSettings }, balance: 1, orders: [], readings: {}, attempts: {} })
  let state = fresh()
  try {
    const saved = JSON.parse(storage.getItem(`${mockPrefix}state`) ?? 'null') as MockState | null
    if (saved?.settings && Array.isArray(saved.orders) && saved.readings) state = { ...saved, attempts: saved.attempts ?? {} }
  } catch { /* Start with new fixtures if saved mock data cannot be read. */ }
  const save = () => storage.setItem(`${mockPrefix}state`, JSON.stringify(state))
  const available = () => state.balance - state.orders.reduce((reserved, order) =>
    reserved + (order.status === 'refund_pending' ? (order.remaining ?? 0) : 0), 0)
  function finalizeRefund(order: MockOrder) {
    if (order.status !== 'paid' && order.status !== 'refund_pending') return
    state.balance -= order.remaining ?? 0
    order.remaining = 0
    order.status = 'refunded'
    delete order.refundAt
  }
  const packages = () => ['single', 'medium', 'large'].map((packageId, i) => ({
    packageId, title: ['Один расклад', 'Три расклада', 'Десять раскладов'][i],
    description: ['Для одного вопроса', 'Для нескольких перспектив', 'Для регулярной практики'][i],
    credits: [1, 3, 10][i]!, amountXtr: state.settings.prices === 'commercial' ? [150, 390, 990][i]! : 1, currency: 'XTR',
  }))
  function settle() {
    let changed = false
    for (const order of state.orders) {
      if (order.status === 'checkout_approved' && order.settleAt && now() >= order.settleAt) {
        order.status = 'paid'
        order.remaining = order.credits
        state.balance += order.credits
        changed = true
      } else if (order.status === 'refund_pending' && order.refundAt && now() >= order.refundAt) {
        finalizeRefund(order)
        changed = true
      } else if (order.status === 'pending' && now() >= Date.parse(order.expiresAt)) {
        order.status = 'expired'
        changed = true
      }
    }
    if (changed) save()
  }
  const publicOrder = ({ requestKey: _key, settleAt: _time, remaining: _remaining, refundAt: _refundAt, ...order }: MockOrder) => ({
    ...order, invoiceUrl: order.status === 'pending' ? `https://t.me/$mock-${order.orderId}` : null,
  })
  function closeReading(attempt: MockReading, reason: NonNullable<MockReading['failed']>) {
    if (attempt.failed) return
    const order = state.orders.find(({ orderId }) => orderId === attempt.orderId)
    if (reason === 'generation_failed' && order) {
      if (attempt.mode === 'refund-reserved' && order.status === 'paid') order.status = 'refund_pending'
      if (attempt.mode === 'refund-completed') finalizeRefund(order)
    }
    attempt.failed = reason
    if (order?.status === 'refunded') attempt.skipped = true
    else {
      if (order) order.remaining = (order.remaining ?? 0) + 1
      state.balance++
    }
    save()
  }

  function readingStatus(id: string) {
    const attempt = Object.hasOwn(state.attempts, id) ? state.attempts[id] : undefined
    if (attempt && !attempt.failed && !Object.hasOwn(state.readings, id)) {
      if (attempt.readyAt !== null && attempt.readyAt < attempt.lease && attempt.readyAt <= now()) {
        if (['error', 'refund-reserved', 'refund-completed'].includes(attempt.mode)) closeReading(attempt, 'generation_failed')
        else {
          state.readings[id] = attempt.result
          save()
        }
      } else if (attempt.lease <= now()) closeReading(attempt, 'lease_expired')
    }
    if (Object.hasOwn(state.readings, id)) {
      return { status: 'completed', interpretation: state.readings[id], readingId: id, freeReadingsBalance: available() }
    }
    if (attempt?.failed) {
      const order = state.orders.find(({ orderId }) => orderId === attempt.orderId)
      const creditOutcome = attempt.skipped ? 'skipped_refunded' : order?.status === 'refund_pending' ? 'reserved'
        : order?.status === 'refunded' ? 'package_refunded' : 'credited'
      return { status: 'failed', readingState: 'refunded', reason: attempt.failed, creditOutcome,
        readingId: id, freeReadingsBalance: available() }
    }
    return attempt ? { status: 'processing', readingId: id, retryAfterMs: 1500 } : { status: 'not_found', readingId: id }
  }

  function claimReadingCredit() {
    if (available() < 1) fail(409, 'insufficient_credit')
    const purchased = state.orders.reduce((total, order) => total + (order.remaining ?? 0), 0)
    const order = state.balance > purchased ? undefined : state.orders
      .filter((item) => item.status === 'paid' && (item.remaining ?? 0) > 0)
      .sort((left, right) => (left.settleAt ?? 0) - (right.settleAt ?? 0) || left.orderId.localeCompare(right.orderId))[0]
    if (order) order.remaining = order.remaining! - 1
    state.balance--
    return order?.orderId
  }
  async function request(path: string, input?: { method?: string; signal?: AbortSignal; body?: Record<string, unknown> }) {
    await pause(state.settings.delay, input?.signal)
    input?.signal?.throwIfAborted()
    if (state.settings.network === 'error') fail(503)
    settle()
    if (state.settings.auth !== 'ok') fail(state.settings.auth === 'none' ? 401 : 503)
    if (path === '/api/auth/telegram') {
      if (state.settings.payment === 'balance-error' && state.orders.some(({ status }) => status === 'paid')) fail(503)
      return { user: { id: 'dev-playground', firstName: 'Тестовый профиль' }, freeReadingsBalance: available() }
    }
    if (path === '/api/telegram/referral') {
      if (state.settings.referral === 'error') fail(503)
      const active = state.settings.referral === 'active'
      return { referralLink: 'https://example.invalid/taro?ref=playground', invitedCount: active ? 5 : 0, rewardedCount: active ? 3 : 0 }
    }
    if (path === '/api/telegram/stars/packages') return packages()
    if (path === '/api/telegram/stars/orders') {
      if (input?.method !== 'POST') return state.orders.slice(0, 25).map(publicOrder)
      const { packageId, requestKey } = input.body ?? {}
      if (typeof requestKey !== 'string') fail(400)
      const old = state.orders.find((entry) => entry.requestKey === requestKey)
      if (old) {
        if (old.packageId !== packageId) fail(409)
        return publicOrder(old)
      }
      const item = packages().find((entry) => entry.packageId === packageId)
      if (!item) fail(400)
      const order: MockOrder = { orderId: crypto.randomUUID(), requestKey, packageId: item.packageId, credits: item.credits,
        amountXtr: item.amountXtr, currency: 'XTR', status: state.settings.payment === 'expired' ? 'expired' : 'pending',
        expiresAt: new Date(now() + 30 * 60_000).toISOString() }
      state.orders.unshift(order)
      save()
      if (state.settings.payment === 'lost') fail(502)
      return publicOrder(order)
    }
    if (path.startsWith('/api/telegram/stars/orders/')) {
      const order = state.orders.find(({ orderId }) => orderId === path.split('/').at(-1))
      if (!order) fail(404)
      return publicOrder(order)
    }
    const recovery = /^\/api\/telegram\/readings\/([^/]+)\/recover$/.exec(path)
    if (recovery) {
      if (input?.method !== 'POST') fail(405)
      if (state.settings.reading === 'status-error') fail(503)
      return readingStatus(decodeURIComponent(recovery[1]!).toLowerCase())
    }
    if (path === '/api/telegram/free-reading' || path === '/api/interpretation') {
      const { readingId, layout, cards } = input?.body ?? {}
      if (!layout || !Array.isArray(cards) || !cards.length) fail(400)
      const id = typeof readingId === 'string' ? readingId.toLowerCase() : ''
      if (path === '/api/telegram/free-reading') {
        if (!id || ['__proto__', 'constructor', 'prototype'].includes(id)) fail(400)
        const existing = readingStatus(id)
        if (existing.status === 'failed') fail(502, 'refunded')
        if (existing.status !== 'not_found') return existing
      }
      const catalogLayout = typeof layout === 'object' && 'id' in layout ? findLayout(layout.id) : undefined
      if (!catalogLayout || cards.length !== catalogLayout.cardsCount) fail(400)
      const mode = state.settings.reading
      const result = interpretation(catalogLayout, cards as ICard[], mode)
      if (path === '/api/interpretation') return result
      if (mode === 'saved') {
        state.readings[id] = result
      } else {
        const readyAt = ['crash', 'expire', 'status-error'].includes(mode) ? null
          : now() + (['slow', 'lost-reservation'].includes(mode) ? 2200 : 0)
        state.attempts[id] = { orderId: claimReadingCredit(), result, mode, readyAt, lease: now() + 150_000 }
      }
      save()
      if (mode === 'lost-reservation' || mode === 'crash') fail(503)
      const outcome = readingStatus(id)
      if (mode === 'lost-result') fail(503)
      if (outcome.status === 'failed') fail(502, 'refunded')
      return outcome
    }
    return fail(404)
  }
  function confirmInvoice(url: string): MockInvoiceStatus {
    settle()
    const order = state.orders.find(({ orderId }) => url === `https://t.me/$mock-${orderId}`)
    if (!order || order.status !== 'pending') return 'failed'
    const outcome = state.settings.payment
    if (outcome === 'cancelled' || outcome === 'failed') return outcome
    if (outcome === 'refund_pending' || outcome === 'refunded') {
      order.status = outcome
      save()
      return 'pending'
    }
    order.status = 'checkout_approved'
    order.settleAt = now() + (outcome === 'delayed' ? 24_000 : outcome === 'pending' ? 6_000 : 1)
    save()
    return outcome === 'pending' || outcome === 'delayed' ? 'pending' : 'paid'
  }
  function simulateRefund(orderId: string, outcome: MockRefundOutcome) {
    settle()
    const order = state.orders.find((item) => item.orderId === orderId)
    if (!order) return 'Заказ недоступен'
    if (outcome === 'external' || outcome === 'duplicate') {
      finalizeRefund(order)
      if (outcome === 'duplicate') finalizeRefund(order)
    } else if (order.status === 'refund_pending' || (order.status === 'paid' && order.remaining === order.credits)) {
      delete order.refundAt
      if (outcome === 'confirmed') finalizeRefund(order)
      else if (outcome === 'rejected') order.status = 'paid'
      else {
        order.status = 'refund_pending'
        if (outcome === 'delayed') order.refundAt = now() + 5_000
      }
    } else return 'Для добровольного возврата нужен неиспользованный пакет'
    save()
    return outcome === 'rejected' ? 'Отказ, резерв освобождён' : `${order.status} · доступно ${available()}`
  }
  return {
    request, confirmInvoice, simulateRefund,
    expireReading: (id: string) => {
      if (!Object.hasOwn(state.attempts, id) || Object.hasOwn(state.readings, id) || state.attempts[id]!.failed) return false
      state.attempts[id]!.lease = now()
      save()
      return true
    },
    refundOrders: () => {
      settle()
      return state.orders.filter(({ status }) => ['paid', 'refund_pending', 'refunded'].includes(status)).map(publicOrder)
    },
    snapshot: () => ({ settings: { ...state.settings }, balance: state.balance }),
    configure: (settings: MockSettings, balance: number) => {
      state.settings = { ...settings, delay: Math.min(10_000, Math.max(0, Number(settings.delay) || 0)) }
      const purchased = state.orders.reduce((total, order) => total + (order.remaining ?? 0), 0)
      state.balance = Number.isSafeInteger(balance) && balance >= purchased ? balance : state.balance
      save()
    },
    reset: () => { state = fresh(); save() },
  }
}
