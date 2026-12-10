import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { createMockBackend, initialMockSettings } = await jiti.import('../app/mock/backend.ts')
const { findLayout } = await jiti.import('../shared/data/layout-catalog.ts')
const layout = findLayout('three_cards')
const cards = [{ id: 0, name: 'Шут' }, { id: 1, name: 'Маг' }, { id: 2, name: 'Верховная Жрица' }]
const auth = '/api/auth/telegram'
const orders = '/api/telegram/stars/orders'
const reading = '/api/telegram/free-reading'
const packages = '/api/telegram/stars/packages'
const settings = { ...initialMockSettings, delay: 0 }
const recover = (id) => [`/api/telegram/readings/${id}/recover`, { method: 'POST' }]

test('purchase history mock paginates fixtures and reflects real mock checkout changes', async () => {
  const { backend, advance } = fixture()
  const history = `${orders}?view=history`
  assert.deepEqual(await backend.request(history), { items: [], nextCursor: null })
  backend.configure({ ...settings, purchaseHistory: 'fixtures' }, 1)
  const first = await backend.request(history)
  const second = await backend.request(`${history}&cursor=${first.nextCursor}`)
  const third = await backend.request(`${history}&cursor=${second.nextCursor}`)
  assert.deepEqual([first.items.length, second.items.length, third.items.length], [10, 10, 3])
  assert.deepEqual(new Set(first.items.map((entry) => entry.status)),
    new Set(['paid', 'pending', 'checkout_approved', 'refund_pending', 'refunded']))
  backend.configure({ ...settings, purchaseHistory: 'error' }, 1)
  await assert.rejects(backend.request(history), { statusCode: 503 })
  assert.deepEqual(await backend.request(orders), [])
  backend.configure(settings, 1)
  const order = await backend.request(orders, { method: 'POST', body: { packageId: 'single', requestKey: 'history-order' } })
  assert.equal((await backend.request(history)).items[0].status, 'pending')
  assert.equal(backend.confirmInvoice(order.invoiceUrl), 'paid')
  assert.equal((await backend.request(history)).items[0].status, 'checkout_approved')
  advance(1)
  const paid = (await backend.request(history)).items[0]
  assert.equal(paid.orderId, order.orderId)
  assert.equal(paid.status, 'paid')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 2)
  backend.configure({ ...settings, payment: 'expired' }, 2)
  await backend.request(orders, { method: 'POST', body: { packageId: 'single', requestKey: 'expired-order' } })
  assert.deepEqual((await backend.request(history)).items, [paid])
})

test('Dev Mock serves empty, paginated, detail and failed history responses', async () => {
  const { backend } = fixture()
  const endpoint = '/api/telegram/readings'
  assert.deepEqual(await backend.request(endpoint), { items: [], nextCursor: null })
  backend.configure({ ...settings, history: 'fixtures' }, 1)
  const first = await backend.request(endpoint)
  const second = await backend.request(`${endpoint}?cursor=${first.nextCursor}`)
  const third = await backend.request(`${endpoint}?cursor=${second.nextCursor}`)
  assert.equal(new Set([...first.items, ...second.items, ...third.items].map(({ readingId }) => readingId)).size, 23)
  assert.deepEqual([first.items.length, second.items.length, third.items.length], [10, 10, 3])
  assert.equal(third.nextCursor, null)
  const path = `${endpoint}/${first.items[0].readingId}`
  assert.equal(first.items[0].spreadName, 'Три карты')
  assert.deepEqual(Object.keys(first.items[0]).sort(), ['createdAt', 'readingId', 'spreadId', 'spreadName'])
  const saved = await backend.request(path)
  assert.match(saved.interpretation, /Тестовая интерпретация №1/)
  assert.deepEqual(saved.cards.map((card) => [card.cardId, card.position, card.isReversed]),
    [[0, 1, false], [1, 2, true], [2, 3, false]])
  assert.equal((await backend.request(`${endpoint}/${first.items[1].readingId}`)).cards, null)
  backend.configure({ ...settings, history: 'error' }, 1)
  await assert.rejects(backend.request(endpoint), { statusCode: 503 })
  await assert.rejects(backend.request(path), { statusCode: 503 })
  backend.configure({ ...settings, history: 'empty' }, 1)
  assert.deepEqual(await backend.request(endpoint), { items: [], nextCursor: null })
  await assert.rejects(backend.request(path), { statusCode: 404 })
})

function fixture() {
  const values = new Map([['spread', 'real-draft']])
  const storage = { getItem: (key) => values.get(key) ?? null, setItem: (key, value) => values.set(key, value) }
  let now = 1_000
  const backend = createMockBackend(storage, () => now)
  backend.configure(settings, 1)
  return { backend, storage, advance: (ms) => { now += ms } }
}

test('mock reading spends once and survives reopening', async () => {
  const { backend, storage } = fixture()
  const input = { method: 'POST', body: { layout: { id: layout.id, name: 'Подмена' }, readingId: 'fixture-reading', cards } }
  await assert.rejects(backend.request(reading, { ...input, body: { ...input.body, layout: { id: 'missing' } } }), { statusCode: 400 })
  const first = await backend.request(reading, input)
  assert.equal(first.freeReadingsBalance, 0)
  assert.match(first.interpretation, /Шут/)
  assert.match(first.interpretation, /Три карты/)
  assert.match(first.interpretation, /Прошлое/)
  const reopened = createMockBackend(storage)
  assert.deepEqual(await reopened.request(reading, input), first)
  assert.deepEqual(await reopened.request(reading, { ...input, body: { ...input.body, layout: { id: 'legacy-layout' } } }), first)
  await assert.rejects(backend.request(reading, { ...input, body: { ...input.body, readingId: 'other' } }), { statusCode: 409 })
  assert.equal(storage.getItem('spread'), 'real-draft')
})

test('mock recovery survives reload after both kinds of lost response and compensates an expired crash once', async () => {
  for (const mode of ['lost-reservation', 'lost-result', 'crash', 'error', 'expire', 'status-error']) {
    const { backend, storage, advance } = fixture()
    backend.configure({ ...settings, reading: mode }, 1)
    const input = { method: 'POST', body: { layout, readingId: 'test-attempt', cards } }
    if (['expire', 'status-error'].includes(mode)) assert.equal((await backend.request(reading, input)).status, 'processing')
    else await assert.rejects(backend.request(reading, input), { statusCode: mode === 'error' ? 502 : 503 })
    const restored = createMockBackend(storage, () => 1000)
    if (mode === 'status-error') {
      await assert.rejects(restored.request(...recover('test-attempt')), { statusCode: 503 })
      restored.configure(settings, 0)
    }
    if (mode === 'lost-reservation') {
      assert.equal((await restored.request(...recover('test-attempt'))).status, 'processing')
      advance(3000)
      assert.equal((await backend.request(...recover('test-attempt'))).status, 'completed')
    } else {
      restored.expireReading('test-attempt')
      const result = await restored.request(...recover('test-attempt'))
      assert.equal(result.status, mode === 'lost-result' ? 'completed' : 'failed')
      assert.deepEqual(await restored.request(...recover('test-attempt')), result)
      assert.equal(result.freeReadingsBalance, mode === 'lost-result' ? 0 : 1)
    }
  }
})

test('mock failure reports a reserved or finally returned Stars package without making a credit available', async () => {
  for (const [mode, creditOutcome] of [['refund-reserved', 'reserved'], ['refund-completed', 'skipped_refunded']]) {
    const { backend, advance } = fixture()
    backend.configure({ ...settings, reading: mode }, 0)
    const order = await backend.request(orders, { method: 'POST', body: { packageId: 'single', requestKey: mode } })
    backend.confirmInvoice(order.invoiceUrl)
    advance(2)
    await assert.rejects(backend.request(reading, { method: 'POST', body: { layout, cards, readingId: mode } }), { statusCode: 502 })
    const result = await backend.request(...recover(mode))
    assert.equal(result.creditOutcome, creditOutcome)
    assert.equal(result.freeReadingsBalance, 0)
  }
})

test('mock order snapshots the price, retries the key and settles delayed payment once', async () => {
  const { backend, advance } = fixture()
  backend.configure({ ...settings, payment: 'lost' }, 0)
  const input = { method: 'POST', body: { packageId: 'medium', requestKey: 'mock-key' } }
  await assert.rejects(backend.request(orders, input), { statusCode: 502 })
  backend.configure({ ...settings, prices: 'commercial', payment: 'delayed' }, 0)
  assert.deepEqual((await backend.request(packages)).map((item) => item.amountXtr), [150, 390, 990])
  const order = await backend.request(orders, input)
  assert.equal(order.amountXtr, 1)
  assert.equal(backend.confirmInvoice(order.invoiceUrl), 'pending')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 0)
  assert.equal((await backend.request(`${orders}/${order.orderId}`)).status, 'checkout_approved')
  advance(24_000)
  assert.equal((await backend.request(`${orders}/${order.orderId}`)).status, 'paid')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 3)
  assert.equal((await backend.request(auth)).freeReadingsBalance, 3)
  assert.equal((await backend.request(orders)).length, 1)
})

test('cancelled, failed and expired mock invoices leave credits unchanged', async () => {
  const { backend } = fixture()
  for (const payment of ['cancelled', 'failed', 'expired']) {
    backend.configure({ ...settings, payment }, 1)
    const order = await backend.request(orders, { method: 'POST', body: { packageId: 'single', requestKey: payment } })
    if (payment === 'expired') assert.equal(order.invoiceUrl, null)
    else assert.equal(backend.confirmInvoice(order.invoiceUrl), payment)
    assert.equal((await backend.request(auth)).freeReadingsBalance, 1)
  }
})

test('mock auth, referral and network failures are independently configurable', async () => {
  const { backend } = fixture()
  backend.configure({ ...settings, referral: 'error' }, 1)
  await assert.rejects(backend.request('/api/telegram/referral'), { statusCode: 503 })
  assert.equal((await backend.request(auth)).user.id, 'dev-playground')
  backend.configure({ ...settings, auth: 'none' }, 1)
  await assert.rejects(backend.request(auth), { statusCode: 401 })
  backend.configure({ ...settings, network: 'error' }, 1)
  await assert.rejects(backend.request(auth), { statusCode: 503 })
  assert.equal(findLayout('three_cards'), layout)
})

test('a balance refresh error preserves the paid order and its credits', async () => {
  const { backend, advance } = fixture()
  backend.configure({ ...settings, payment: 'balance-error' }, 0)
  const order = await backend.request(orders, {
    method: 'POST', body: { packageId: 'single', requestKey: 'refresh-error' },
  })
  assert.equal(backend.confirmInvoice(order.invoiceUrl), 'paid')
  advance(1)
  await assert.rejects(backend.request(auth), { statusCode: 503 })
  assert.equal((await backend.request(`${orders}/${order.orderId}`)).status, 'paid')
  backend.configure(settings, backend.snapshot().balance)
  assert.equal((await backend.request(auth)).freeReadingsBalance, 1)
})

test('mock refunds reserve credits, release after rejection and consume only the remaining package credits', async () => {
  const { backend, advance } = fixture()
  const order = await backend.request(orders, {
    method: 'POST', body: { packageId: 'medium', requestKey: 'refund-demo' },
  })
  backend.confirmInvoice(order.invoiceUrl)
  advance(10)
  assert.equal((await backend.request(auth)).freeReadingsBalance, 4)
  backend.simulateRefund(order.orderId, 'unknown')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 1)
  backend.simulateRefund(order.orderId, 'rejected')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 4)
  for (const readingId of ['bonus', 'purchased']) {
    await backend.request(reading, { method: 'POST', body: { layout, readingId, cards } })
  }
  assert.match(backend.simulateRefund(order.orderId, 'confirmed'), /неиспользованный/)
  backend.simulateRefund(order.orderId, 'duplicate')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 0)
  assert.equal((await backend.request(`${orders}/${order.orderId}`)).status, 'refunded')
  backend.simulateRefund(order.orderId, 'duplicate')
  assert.equal((await backend.request(auth)).freeReadingsBalance, 0)
})
