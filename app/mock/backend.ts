import type { ICard, ICardLayout } from '../../shared/types'
import { interpretation, layouts } from './fixtures'

export const mockPrefix = 'taro:mock:'
export const initialMockSettings = {
  auth: 'ok', referral: 'active', prices: 'test', payment: 'paid', reading: 'normal', network: 'ok', delay: 180,
}
export type MockSettings = typeof initialMockSettings
export type MockInvoiceStatus = 'paid' | 'cancelled' | 'failed' | 'pending'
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
}
interface MockState {
  settings: MockSettings
  balance: number
  orders: MockOrder[]
  readings: Record<string, string>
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
  const fresh = (): MockState => ({ settings: { ...initialMockSettings }, balance: 1, orders: [], readings: {} })
  let state = fresh()
  try {
    const saved = JSON.parse(storage.getItem(`${mockPrefix}state`) ?? 'null') as MockState | null
    if (saved?.settings && Array.isArray(saved.orders) && saved.readings) state = saved
  } catch { /* Start with new fixtures if saved mock data cannot be read. */ }
  const save = () => storage.setItem(`${mockPrefix}state`, JSON.stringify(state))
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
        state.balance += order.credits
        changed = true
      } else if (order.status === 'pending' && now() >= Date.parse(order.expiresAt)) {
        order.status = 'expired'
        changed = true
      }
    }
    if (changed) save()
  }
  const publicOrder = ({ requestKey: _key, settleAt: _time, ...order }: MockOrder) => ({
    ...order, invoiceUrl: order.status === 'pending' ? `https://t.me/$mock-${order.orderId}` : null,
  })
  async function request(path: string, input?: { method?: string; signal?: AbortSignal; body?: Record<string, unknown> }) {
    await pause(state.settings.delay, input?.signal)
    input?.signal?.throwIfAborted()
    if (state.settings.network === 'error') fail(503)
    const url = new URL(path, 'http://mock.invalid')
    if (url.pathname === '/layout') return layouts.filter(({ id }) => !url.searchParams.has('id') || url.searchParams.get('id') === id)
    settle()
    if (state.settings.auth !== 'ok') fail(state.settings.auth === 'none' ? 401 : 503)
    if (path === '/api/auth/telegram') {
      if (state.settings.payment === 'balance-error' && state.orders.some(({ status }) => status === 'paid')) fail(503)
      return { user: { id: 'dev-playground', firstName: 'Тестовый профиль' }, freeReadingsBalance: state.balance }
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
    if (path === '/api/telegram/free-reading' || path === '/api/interpretation') {
      const { readingId, layout, cards } = input?.body ?? {}
      if (!layout || !Array.isArray(cards) || !cards.length) fail(400)
      const id = typeof readingId === 'string' ? readingId : ''
      const saved = id && Object.hasOwn(state.readings, id) ? state.readings[id] : undefined
      if (!saved && path !== '/api/interpretation' && state.settings.reading !== 'saved' && state.balance < 1) fail(409, 'insufficient_credit')
      if (!saved && state.settings.reading === 'slow') await pause(2200, input?.signal)
      input?.signal?.throwIfAborted()
      const latest = id && Object.hasOwn(state.readings, id) ? state.readings[id] : saved
      const result = latest ?? interpretation(layout as ICardLayout, cards as ICard[], state.settings.reading)
      if (path === '/api/interpretation') return result
      if (!id) fail(400)
      if (!latest && state.settings.reading === 'error') fail(502, 'refunded')
      if (!latest && state.settings.reading !== 'saved') {
        if (state.balance < 1) fail(409, 'insufficient_credit')
        state.balance--
      }
      state.readings[id] = result
      save()
      return { status: 'completed', interpretation: result, readingId: id, freeReadingsBalance: state.balance }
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
  return {
    request, confirmInvoice,
    snapshot: () => ({ settings: { ...state.settings }, balance: state.balance }),
    configure: (settings: MockSettings, balance: number) => {
      state.settings = { ...settings, delay: Math.min(10_000, Math.max(0, Number(settings.delay) || 0)) }
      state.balance = Number.isSafeInteger(balance) && balance >= 0 ? balance : state.balance
      save()
    },
    reset: () => { state = fresh(); save() },
  }
}
