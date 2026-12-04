import assert from 'node:assert/strict'
import test from 'node:test'
import { setImmediate as tick } from 'node:timers/promises'
import { effectScope, ref } from 'vue'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { useTelegramStars } = await jiti.import('../app/composables/useTelegramStars.ts')
const catalog = [{ packageId: 'single', title: 'Один расклад', description: 'Расклад Таро', amountXtr: 1, credits: 1, currency: 'XTR' }]
const pending = { packageId: 'single', orderId: 'fixture-order', credits: 1, amountXtr: 1, status: 'pending', invoiceUrl: 'https://t.me/$fixture' }

function setup(t, { fetchOrder, storage = new Map(), useSdk = true } = {}) {
  const opened = ref(false)
  const telegram = { user: ref({ id: '123' }), balance: ref(0), isTelegram: ref(true), initData: ref('fixture-a') }
  const calls = []
  let invoice
  let recent = []
  let status = pending
  let refresh = async () => true
  telegram.refreshAccount = () => refresh()
  const globals = {
    useTelegram: () => telegram,
    useState: () => opened,
    localStorage: {
      getItem: (key) => storage.get(key),
      setItem: (key, value) => storage.set(key, value),
      removeItem: (key) => storage.delete(key),
    },
    window: useSdk ? { Telegram: { WebApp: { openInvoice: (url, callback) => { invoice = { url, callback } } } } } : {},
    $fetch: async (url, options) => {
      const route = url.replace('/api/telegram/stars', '')
      calls.push({ route, ...options })
      if (route === '/packages') return catalog
      if (route === '/orders' && !options.method) return recent
      if (route === '/orders' && fetchOrder) return fetchOrder(options.body)
      return status
    },
  }
  const original = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  Object.assign(globalThis, globals)
  const scope = effectScope()
  const flow = scope.run(() => useTelegramStars())
  t.after(() => {
    scope.stop()
    for (const [name, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })
  return {
    telegram, opened, calls, flow, storage,
    setStatus: (value) => { status = value },
    setRecent: (value) => { recent = value },
    setRefresh: (value) => { refresh = value },
    invoice: () => invoice,
    open: async () => { opened.value = true; await tick() },
  }
}

test('catalog uses server prices and retry preserves the key after double click and lost response', async (t) => {
  let post = 0
  let reject
  const fixture = setup(t, {
    fetchOrder: () => {
      if (++post === 1) return new Promise((_, fail) => { reject = fail })
      return pending
    },
  })
  await fixture.open()
  assert.deepEqual(fixture.flow.packages.value, catalog)
  const first = fixture.flow.purchase('single')
  assert.equal(fixture.flow.purchase('single'), undefined)
  await tick()
  reject(new Error('lost response'))
  await first
  const saved = JSON.parse(fixture.storage.get('taro:stars:123'))
  assert.equal(saved.orderId, undefined)
  assert.doesNotMatch(JSON.stringify(saved), /fixture-a/)
  await fixture.flow.purchase('single')
  const bodies = fixture.calls.filter(({ method }) => method === 'POST').map(({ body }) => body)
  assert.deepEqual(bodies, [
    { packageId: 'single', requestKey: saved.requestKey },
    { packageId: 'single', requestKey: saved.requestKey },
  ])
  assert.equal(fixture.invoice().url, pending.invoiceUrl)
  assert.equal(fixture.telegram.balance.value, 0)
})

test('paid callback waits for the server and a balance refresh error preserves success', async (t) => {
  const fixture = setup(t)
  await fixture.open()
  await fixture.flow.purchase('single')
  fixture.setStatus({ ...pending, status: 'paid' })
  fixture.setRefresh(async () => false)
  fixture.invoice().callback('paid')
  assert.equal(fixture.telegram.balance.value, 0)
  await tick()
  assert.equal(fixture.flow.order.value.status, 'paid')
  assert.equal(fixture.flow.balancePending.value, true)
  fixture.setRefresh(async () => { fixture.telegram.balance.value = 4; return true })
  await fixture.flow.retryBalance()
  assert.equal(fixture.telegram.balance.value, 4)
  assert.equal(fixture.flow.balancePending.value, false)
})

test('cancelled is verified without crediting and reopens only the existing attempt', async (t) => {
  const fixture = setup(t)
  await fixture.open()
  await fixture.flow.purchase('single')
  fixture.invoice().callback('cancelled')
  await tick()
  assert.equal(fixture.flow.hint.value, 'cancelled')
  assert.equal(fixture.flow.canResume.value, true)
  assert.equal(fixture.telegram.balance.value, 0)
  const originalKey = fixture.flow.attempt.value.requestKey
  await fixture.flow.purchase('single')
  assert.equal(fixture.flow.attempt.value.requestKey, originalKey)
})

for (const callback of ['pending', 'failed']) {
  test(`${callback} callback polls once per order, then leaves a checkable pending attempt`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const fixture = setup(t)
    await fixture.open()
    await fixture.flow.purchase('single')
    fixture.invoice().callback(callback)
    await tick()
    assert.equal(fixture.flow.phase.value, 'polling')
    assert.equal(fixture.flow.checkStatus(), undefined)
    t.mock.timers.tick(20_000)
    await tick()
    assert.equal(fixture.flow.phase.value, null)
    assert.equal(fixture.flow.delayed.value, true)
    assert.equal(fixture.flow.canResume.value, false)
    assert.equal(fixture.telegram.balance.value, 0)
  })
}

test('restoring an approved checkout never opens invoice and old callbacks cannot cross accounts', async (t) => {
  const storage = new Map([['taro:stars:123', JSON.stringify({
    packageId: 'single', requestKey: 'original', orderId: pending.orderId, invoiceOpened: true,
  })]])
  const fixture = setup(t, { storage })
  const approved = { ...pending, status: 'checkout_approved', invoiceUrl: null }
  fixture.setRecent([approved])
  await fixture.open()
  assert.equal(fixture.flow.order.value.status, 'checkout_approved')
  assert.equal(fixture.invoice(), undefined)
  assert.equal(fixture.flow.canResume.value, false)
  fixture.opened.value = false
  fixture.telegram.user.value = { id: '456' }
  fixture.telegram.initData.value = 'fixture-b'
  fixture.setRecent([])
  await fixture.open()
  assert.equal(fixture.flow.attempt.value, null)
  await fixture.flow.purchase('single')
  const old = fixture.invoice()
  fixture.opened.value = false
  fixture.telegram.user.value = { id: '123' }
  fixture.telegram.initData.value = 'fixture-a'
  old.callback('paid')
  assert.equal(fixture.flow.hint.value, null)
  assert.equal(JSON.parse(storage.get('taro:stars:123')).requestKey, 'original')
})

test('closing cancels polling without forgetting the invoice; reopening reconciles expiry', async (t) => {
  const fixture = setup(t)
  await fixture.open()
  await fixture.flow.purchase('single')
  fixture.invoice().callback('paid')
  await tick()
  const statusCall = fixture.calls.find(({ route }) => route === '/orders/fixture-order')
  assert.equal(statusCall.signal.aborted, false)
  fixture.opened.value = false
  assert.equal(statusCall.signal.aborted, true)
  assert.equal(fixture.flow.attempt.value.invoiceOpened, true)
  fixture.setRecent([{ ...pending, status: 'expired', invoiceUrl: null }])
  await fixture.open()
  assert.equal(fixture.flow.order.value.status, 'expired')
  assert.equal(fixture.flow.canReset.value, true)
  assert.equal(fixture.telegram.balance.value, 0)
})

test('missing SDK and non-Telegram sessions cannot open an invoice', async (t) => {
  const fixture = setup(t, { useSdk: false })
  fixture.telegram.isTelegram.value = false
  await fixture.open()
  assert.equal(fixture.calls.length, 0)
  fixture.telegram.isTelegram.value = true
  await tick()
  await fixture.flow.purchase('single')
  assert.match(fixture.flow.error.value, /Не удалось открыть счёт/)
  assert.equal(fixture.flow.attempt.value, null)
  assert.equal(fixture.calls.some(({ method }) => method === 'POST'), false)
})
