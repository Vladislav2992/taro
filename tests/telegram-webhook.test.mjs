import assert from 'node:assert/strict'
import test from 'node:test'
import { createApp, toWebHandler } from 'h3'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { answerTelegramPreCheckoutQuery } = await jiti.import('../server/utils/telegram-bot-api.ts')
const { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } = await jiti.import('../server/utils/telegram-stars-checkout.ts')
const { TelegramStarsPaymentConflictError } = await jiti.import('../server/utils/telegram-credits.ts')
const { processTelegramWebhookUpdate, TELEGRAM_UPDATE_MAX_BYTES } = await jiti.import('../server/utils/telegram-stars-webhook.ts')

const orderId = 'eecd88bf-5780-4d87-9b02-9938a2492996'
const checkout = { id: 'checkout-1', from: { id: 123 }, invoice_payload: orderId, currency: 'XTR', total_amount: 1 }
const payment = { invoice_payload: orderId, currency: 'XTR', total_amount: 1, telegram_payment_charge_id: 'charge-1' }
const checkoutUpdate = { update_id: 21, pre_checkout_query: checkout }
const successUpdate = { update_id: 22, message: { from: { id: 123, first_name: 'private-name' }, successful_payment: payment } }

function handlers(overrides = {}) {
  const unexpected = async () => { assert.fail('Unexpected webhook handler call') }
  return { approve: unexpected, answer: unexpected, confirm: unexpected, archive: unexpected, ...overrides }
}

test('webhook authenticates before reading, rejects malformed and oversized bodies', async (t) => {
  let secret = ''
  const globals = { useRuntimeConfig: () => ({ telegramWebhookSecret: secret, telegramBotToken: 'fixture-token' }) }
  Object.assign(globalThis, globals)
  t.after(() => { for (const name of Object.keys(globals)) delete globalThis[name] })
  const handler = await jiti.import('../server/api/telegram/webhook.post.ts', { default: true })
  const api = toWebHandler(createApp().use(handler))
  const request = (provided, body, headers = {}) => new Request('https://example.invalid/api/telegram/webhook', {
    method: 'POST',
    body,
    duplex: 'half',
    headers: { ...headers, ...(provided ? { 'X-Telegram-Bot-Api-Secret-Token': provided } : {}) },
  })
  assert.equal((await api(request(undefined, '{}'))).status, 503)
  secret = 'fixture-secret'
  assert.equal((await api(request(undefined, 'bad-json'))).status, 401)
  assert.equal((await api(request('wrongxx-secret', 'bad-json'))).status, 401)
  assert.equal((await api(request(secret, 'bad-json'))).status, 400)
  assert.equal((await api(request(secret, '{}'))).status, 400)
  assert.equal((await api(request(secret, '', { 'content-length': String(TELEGRAM_UPDATE_MAX_BYTES + 1) }))).status, 413)
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(TELEGRAM_UPDATE_MAX_BYTES))
      controller.enqueue(new Uint8Array(1))
      controller.close()
    },
  })
  assert.equal((await api(request(secret, stream))).status, 413)
  const ignored = await api(request(secret, JSON.stringify({ update_id: 20, message: { text: '/paysupport' } })))
  assert.equal(ignored.status, 200)
  assert.deepEqual(await ignored.json(), { ok: true })
})

test('checkout replies after the durable decision and repeats it after a lost answer', async () => {
  let committed = false
  let attempts = 0
  const dependencies = handlers({
    approve: async (value) => {
      assert.deepEqual(value, { id: 'checkout-1', telegramId: '123', orderId, currency: 'XTR', amount: 1 })
      committed = true
      return true
    },
    answer: async (id, approved) => {
      assert.equal(committed, true)
      assert.deepEqual([id, approved], ['checkout-1', true])
      if (++attempts === 1) throw new Error('lost answer')
    },
  })
  await assert.rejects(processTelegramWebhookUpdate(checkoutUpdate, dependencies), /lost answer/)
  await processTelegramWebhookUpdate(checkoutUpdate, dependencies)
  assert.equal(attempts, 2)

  for (const invalid of [{ currency: 'USD' }, { invoice_payload: 'invalid' }, { total_amount: -1 }]) {
    await processTelegramWebhookUpdate({ ...checkoutUpdate, pre_checkout_query: { ...checkout, ...invalid } },
      handlers({ answer: async (id, approved) => assert.deepEqual([id, approved], ['checkout-1', false]) }))
  }
  await assert.rejects(processTelegramWebhookUpdate(checkoutUpdate, handlers({
    approve: async () => { throw Object.assign(new Error('lock timeout'), { code: '55P03' }) },
  })), { statusCode: 503 })
})

test('the checkout budget rejects a second local request without waiting for the pool', async () => {
  let release
  const first = runTelegramCheckoutWithBudget(() => new Promise((resolve) => { release = resolve }))
  await assert.rejects(runTelegramCheckoutWithBudget(async () => true), { statusCode: 503 })
  release(true)
  assert.equal(await first, true)
  assert.equal(await runTelegramCheckoutWithBudget(async () => false), false)
})

test('checkout writes in one statement and reads replay only on a miss', async () => {
  const input = { id: 'checkout-1', telegramId: '123', orderId, currency: 'XTR', amount: 1 }
  const statements = []
  let writes = true
  const sql = { begin: (run) => run(async (parts) => {
    const statement = parts.join('?')
    statements.push(statement)
    if (statement.includes('set_config')) return []
    if (statement.includes('UPDATE telegram_stars_orders')) return writes ? [{ order_id: orderId }] : []
    return [{ replay: true }]
  }) }
  assert.equal(await approveTelegramStarsCheckout(sql, input), true)
  assert.equal(statements.length, 2)
  assert.match(statements[1], /WITH candidate AS MATERIALIZED/)
  writes = false
  statements.length = 0
  assert.equal(await approveTelegramStarsCheckout(sql, input), true)
  assert.equal(statements.length, 3)
  assert.match(statements[2], /pre_checkout_query_id/)
  statements.length = 0
  await assert.rejects(approveTelegramStarsCheckout(sql, input, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual(statements, [])
})

test('the checkout wall deadline keeps the local slot reserved until SQL settles', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release
  let signal
  const first = runTelegramCheckoutWithBudget((deadlineSignal) => {
    signal = deadlineSignal
    return new Promise((resolve) => { release = resolve })
  })
  const rejected = assert.rejects(first, { statusCode: 503 })
  t.mock.timers.tick(4_000)
  await rejected
  assert.equal(signal.aborted, true)
  await assert.rejects(runTelegramCheckoutWithBudget(async () => true), { statusCode: 503 })
  release(true)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(await runTelegramCheckoutWithBudget(async () => false), false)
})

test('answerPreCheckoutQuery uses its own timeout and validates the Bot API result', async (t) => {
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 2_500)
    return new AbortController().signal
  })
  const answer = { pre_checkout_query_id: 'checkout-1', ok: false, error_message: 'Заказ недоступен' }
  await answerTelegramPreCheckoutQuery('fixture-token', answer, async (url, options) => {
    assert.equal(url, 'https://api.telegram.org/botfixture-token/answerPreCheckoutQuery')
    assert.deepEqual(JSON.parse(options.body), answer)
    return Response.json({ ok: true, result: true })
  })
  await assert.rejects(answerTelegramPreCheckoutQuery('fixture-token', answer,
    async () => Response.json({ ok: true, result: false })), { statusCode: 502 })
})

test('payments wait for confirmation, and retry transient failures without acknowledging', async () => {
  const expected = { orderId, telegramId: '123', currency: 'XTR', amount: 1, chargeId: 'charge-1' }
  let attempts = 0
  const dependencies = handlers({
    confirm: async (value) => {
      assert.deepEqual(value, expected)
      if (++attempts === 1) throw new Error('transient PostgreSQL failure')
    },
  })
  await assert.rejects(processTelegramWebhookUpdate(successUpdate, dependencies), { statusCode: 503 })
  await processTelegramWebhookUpdate(successUpdate, dependencies)
  assert.equal(attempts, 2)
})

test('conflicts, malformed successful payments and refunds require durable evidence', async () => {
  const incidents = []
  const archive = async (incident) => { incidents.push(incident) }
  await processTelegramWebhookUpdate(successUpdate, handlers({
    confirm: async () => { throw new TelegramStarsPaymentConflictError('conflict', 'charge_reused') },
    archive,
  }))
  await processTelegramWebhookUpdate({ update_id: 23, message: { successful_payment: { currency: 'XTR' } } }, handlers({ archive }))
  await processTelegramWebhookUpdate({ update_id: 24, message: { refunded_payment: payment } }, handlers({ archive }))
  assert.deepEqual(incidents.map(({ updateId, reason }) => [updateId, reason]), [
    [22, 'charge_reused'], [23, 'invalid_successful_payment'], [24, 'refund_requires_reconciliation'],
  ])
  assert.deepEqual(incidents[0].evidence, { orderId, telegramId: '123', currency: 'XTR', amount: 1, chargeId: 'charge-1' })
  assert.doesNotMatch(JSON.stringify(incidents), /private-name/)
  await assert.rejects(processTelegramWebhookUpdate({ update_id: 24, message: { refunded_payment: payment } }, handlers({
    archive: async () => { throw new Error('database unavailable') },
  })), { statusCode: 503 })
})
