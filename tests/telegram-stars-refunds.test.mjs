import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'
import { createApp, eventHandler, toWebHandler } from 'h3'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { refundTelegramStarPayment, getTelegramStarBalance, getTelegramStarTransactions, sendTelegramPaymentSupport } =
  await jiti.import('../server/utils/telegram-bot-api.ts')
const { requireStarsOperator } = await jiti.import('../server/utils/telegram-stars-operator.ts')
const { readStarsTransactionPages, compareStarsTransactions } = await jiti.import('../server/utils/telegram-stars-reconciliation.ts')
const { processTelegramWebhookUpdate } = await jiti.import('../server/utils/telegram-stars-webhook.ts')
const { TelegramStarsPaymentConflictError } = await jiti.import('../server/utils/telegram-credits.ts')
const orderId = '3d49a980-35d0-4ad8-83d0-344a6653248f'
const evidence = { orderId, telegramId: '123', currency: 'XTR', amount: 9, chargeId: 'fixture-charge' }
const local = { order_id: orderId, telegram_id: '123', status: 'refund_pending', amount_xtr: 9,
  currency: 'XTR', telegram_payment_charge_id: evidence.chargeId }
const partner = { type: 'user', transaction_type: 'invoice_payment', user: { id: 123 }, invoice_payload: orderId }
const transaction = { id: evidence.chargeId, date: 12345, amount: 9 }
const response = (value, status = 200) => Response.json(value, { status })

test('Bot API classifies refund answers conservatively and sends original charge and payer only', async () => {
  const sends = []
  const call = async (outcome) => refundTelegramStarPayment('fixture-token', evidence, async (_url, request) => {
    sends.push(JSON.parse(request.body))
    assert.equal(request.redirect, 'error')
    assert.ok(request.signal instanceof AbortSignal)
    return outcome()
  })
  assert.equal(await call(() => response({ ok: true, result: true })), 'confirmed')
  assert.equal(await call(() => response({ ok: false, error_code: 401 }, 401)), 'rejected')
  assert.equal(await call(() => response({ ok: false, error_code: 400, description: 'already refunded' }, 400)), 'unknown')
  assert.equal(await call(() => response({ ok: false }, 503)), 'unknown')
  assert.equal(await call(() => { throw new Error('network') }), 'unknown')
  assert.equal(await call(() => new Response('invalid JSON')), 'unknown')
  assert.equal(sends.length, 6)
  assert.deepEqual(sends[0], { user_id: 123, telegram_payment_charge_id: evidence.chargeId })
})

test('ledger calls track direction across pages and keep an incomplete result explicit', async () => {
  const incoming = { ...transaction, source: partner }
  const outgoing = { ...transaction, receiver: partner }
  const pages = new Map([[0, [incoming]], [1, [outgoing]], [2, []]])
  const offsets = []
  const readPage = (offset, limit) => getTelegramStarTransactions('fixture-token', offset, limit, async (_url, options) => {
    offsets.push(JSON.parse(options.body))
    return response({ ok: true, result: { transactions: pages.get(offset) } })
  })
  const ledger = await readStarsTransactionPages(readPage, 3)
  assert.equal(ledger.stable && ledger.exhausted, true)
  assert.deepEqual(offsets.map(({ offset }) => offset), [0, 1, 2, 0])
  assert.ok(offsets.every(({ limit }) => limit === 100))
  const verified = compareStarsTransactions(ledger.transactions, [local], true)
  assert.deepEqual(verified.refunds, [evidence])
  assert.ok(verified.issues.every(({ reason }) => !reason.includes('without_telegram')))
  const incomplete = await readStarsTransactionPages(readPage, 1)
  assert.equal(incomplete.exhausted, false)
  const settled = { ...local, status: 'refunded' }
  assert.ok(compareStarsTransactions([incoming], [settled], true).issues.some(({ reason }) => reason === 'local_refund_without_telegram_confirmation'))
  assert.deepEqual(compareStarsTransactions([incoming], [settled], false).issues, [])
  assert.deepEqual(await getTelegramStarBalance('fixture-token', async () =>
    response({ ok: true, result: { amount: 100, nanostar_amount: 7 } })), { amount: 100, nanostar_amount: 7 })
})

test('reconciliation flags duplicate or conflicting evidence without producing a refund', () => {
  const outgoing = { ...transaction, receiver: partner }
  for (const [items, reason] of [
    [[outgoing, outgoing], 'duplicate_transaction'],
    [[{ ...outgoing, amount: 10 }], 'amount_mismatch'],
    [[{ ...outgoing, receiver: { ...partner, user: { id: 321 } } }], 'owner_mismatch'],
    [[{ ...outgoing, receiver: { ...partner, transaction_type: 'gift_purchase' } }], 'unknown_transaction'],
  ]) {
    const report = compareStarsTransactions(items, [local], false)
    assert.deepEqual(report.refunds, [])
    assert.ok(report.issues.some((issue) => issue.reason === reason))
    assert.doesNotMatch(JSON.stringify(report), /fixture-charge/)
  }
})

test('refunded_payment takes priority over commands and uses the private peer as payer', async () => {
  const calls = []
  const incidents = []
  const handlers = {
    approve: async () => assert.fail(),
    answer: async () => assert.fail(),
    confirm: async () => assert.fail(),
    refund: async (payment) => { calls.push(payment) },
    archive: async (incident) => { incidents.push(incident) },
    support: async (...args) => { calls.push(args) },
  }
  const refunded = { currency: 'XTR', total_amount: 9, invoice_payload: orderId, telegram_payment_charge_id: evidence.chargeId }
  const event = { update_id: 1, message: { chat: { type: 'private', id: 123 }, from: { id: 999, is_bot: true },
    text: '/paysupport', refunded_payment: refunded } }
  await processTelegramWebhookUpdate(event, handlers)
  assert.deepEqual(calls, [evidence])
  await processTelegramWebhookUpdate({ update_id: 2, message: { chat: { type: 'private', id: 123 },
    from: { id: 123 }, text: '/paysupport@TestBot' } }, handlers)
  assert.deepEqual(calls.at(-1), [123, 'TestBot'])
  await processTelegramWebhookUpdate({ ...event, update_id: 3 }, { ...handlers,
    refund: async () => { throw new TelegramStarsPaymentConflictError('fixture', 'refund_order_not_found') } })
  assert.equal(incidents.at(-1).reason, 'refund_order_not_found')
  await assert.rejects(processTelegramWebhookUpdate({ ...event, update_id: 4 }, { ...handlers,
    refund: async () => { throw new Error('database offline') } }), { statusCode: 503 })
  let message
  await sendTelegramPaymentSupport('fixture-token', 123, 'support@example.invalid', async (_url, request) => {
    message = JSON.parse(request.body)
    return response({ ok: true, result: {} })
  })
  assert.equal(message.chat_id, 123)
  assert.match(message.text, /orderId/)
  assert.match(message.text, /support@example\.invalid/)
})

test('operator authorization is separately configured and ignores client admin claims', async (t) => {
  const previous = globalThis.useRuntimeConfig
  t.after(() => { globalThis.useRuntimeConfig = previous })
  const token = 'f'.repeat(43)
  const config = { starsOperatorToken: '', starsOperatorLabel: 'test-operator' }
  globalThis.useRuntimeConfig = () => config
  const app = createApp()
  app.use(eventHandler((event) => requireStarsOperator(event)))
  const handle = toWebHandler(app)
  const invoke = (authorization) => handle(new Request('http://localhost/', {
    headers: { authorization, 'x-admin': 'true' },
  }))
  assert.equal((await invoke(`Bearer ${token}`)).status, 404)
  config.starsOperatorToken = token
  assert.equal((await invoke(`Bearer ${'x'.repeat(43)}`)).status, 401)
  const result = await invoke(`Bearer ${token}`)
  assert.equal(result.status, 200)
  assert.equal(result.headers.get('cache-control'), 'private, no-store')
})
