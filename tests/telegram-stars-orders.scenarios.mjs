import assert from 'node:assert/strict'
import { createJiti } from 'jiti'

export async function testStarsOrderPersistence(db) {
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { createStarsOrder, getStarsOrder, listStarsOrders } = await jiti.import('../server/utils/telegram-stars-orders.ts')
  const { getStarsPackages } = await jiti.import('../server/utils/telegram-stars-packages.ts')
  const { confirmTelegramStarsPurchase } = await jiti.import('../server/utils/telegram-credits.ts')
  const owner = 'invoice-owner'
  const other = 'invoice-other'
  await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance)
    VALUES (${owner}, ${owner}, 1), (${other}, ${other}, 0)`
  const config = { starsPriceSingle: '1', starsPriceMedium: '1', starsPriceLarge: '1', starsOrderTtlMinutes: 30 }
  const changed = { ...config, starsPriceMedium: '390', starsOrderTtlMinutes: 5 }
  const calls = []
  const mockInvoice = async (invoice) => {
    calls.push(invoice)
    const ordinal = calls.length
    // A separate transaction can observe the order while Telegram is in flight.
    const [saved] = await db`
      SELECT status, amount_xtr, remaining_credits FROM telegram_stars_orders WHERE order_id = ${invoice.payload}
    `
    assert.deepEqual(saved, { status: 'pending', amount_xtr: invoice.prices[0].amount, remaining_credits: 0 })
    return `https://t.me/$fixture${ordinal}`
  }
  const place = (requestKey, {
    telegramId = owner, packageId = 'medium', prices = config, invoice = mockInvoice, sql = db,
  } = {}) => createStarsOrder(sql, telegramId, { packageId, requestKey }, prices, invoice)

  await assert.rejects(place('missing-config', { prices: { ...config, starsPriceLarge: '' } }), { statusCode: 503 })
  await assert.rejects(place('unknown-package', { packageId: 'unknown' }), { statusCode: 400 })
  await assert.rejects(place('unregistered', { telegramId: 'not-registered' }), { statusCode: 409 })
  assert.equal(calls.length, 0)

  const order = await place('initial')
  assert.equal(order.status, 'pending')
  assert.equal(order.credits, 3)
  assert.equal(order.amountXtr, 1)
  assert.equal(order.invoiceUrl, 'https://t.me/$fixture1')
  assert.equal(order.expiresAt - order.createdAt, 30 * 60_000)
  const selectedPackage = getStarsPackages(config).find(({ packageId }) => packageId === 'medium')
  assert.deepEqual(calls[0], {
    title: selectedPackage.title, description: selectedPackage.description, payload: order.orderId,
    provider_token: '', currency: 'XTR', prices: [{ label: selectedPackage.title, amount: 1 }],
  })
  assert.ok(Buffer.byteLength(calls[0].payload) <= 128)
  assert.deepEqual(await getStarsOrder(db, owner, order.orderId), order)
  assert.deepEqual(await place('initial', { prices: changed }), order)
  await assert.rejects(place('initial', { packageId: 'large' }), { statusCode: 409 })
  await assert.rejects(getStarsOrder(db, other, order.orderId), { statusCode: 404 })
  assert.deepEqual(await listStarsOrders(db, other), [])
  for (const key of ['requestKey', 'telegramId', 'preCheckoutQueryId', 'telegramPaymentChargeId']) {
    assert.equal(key in order, false)
  }
  assert.equal(calls.length, 1)

  const doubles = await Promise.all([place('parallel'), place('parallel')])
  assert.deepEqual(doubles[0], doubles[1])
  const [parallel] = await db`
    SELECT COUNT(*)::int AS count FROM telegram_stars_orders WHERE telegram_id = ${owner} AND request_key = 'parallel'
  `
  assert.equal(parallel.count, 1)
  assert.ok(calls.slice(1).every((request) => request.payload === doubles[0].orderId))

  let lostPayload
  await assert.rejects(place('lost-response', {
    invoice: async (data) => {
      lostPayload = data.payload
      await mockInvoice(data)
      throw new Error('simulated lost Telegram response')
    },
  }), /lost Telegram response/)
  const linked = await place('lost-response', { prices: changed })
  assert.equal(linked.orderId, lostPayload)
  assert.equal(linked.amountXtr, 1, 'Invoice recovery uses the recorded price, not the new catalog')
  assert.equal(calls.at(-1).prices[0].amount, 1)
  assert.equal((await place('new-price', { prices: changed, invoice: mockInvoice })).amountXtr, 390)

  const interruptedSql = (strings, ...values) => {
    if (strings[0].includes('UPDATE telegram_stars_orders SET invoice_url')) throw new Error('simulated persistence failure')
    return db(strings, ...values)
  }
  await assert.rejects(place('save-failed', { sql: interruptedSql }), /persistence failure/)
  const interruptedPayload = calls.at(-1).payload
  assert.equal((await getStarsOrder(db, owner, interruptedPayload)).invoiceUrl, null)
  assert.equal((await place('save-failed')).orderId, interruptedPayload)

  await db`UPDATE telegram_stars_orders SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
    WHERE order_id = ${order.orderId}`
  const beforeExpiryReads = calls.length
  const expired = await place('initial')
  assert.equal(expired.status, 'expired')
  assert.equal(expired.orderId, order.orderId)
  assert.equal(expired.invoiceUrl, null)
  assert.deepEqual(await getStarsOrder(db, owner, order.orderId), expired)

  // Checkout approval can outlive the initial TTL. No invoice is recreated.
  await db`UPDATE telegram_stars_orders SET status = 'checkout_approved', pre_checkout_query_id = 'fixture-approved'
    WHERE order_id = ${order.orderId}`
  assert.equal((await place('initial')).status, 'checkout_approved')
  assert.equal((await place('initial')).invoiceUrl, null)
  assert.equal(calls.length, beforeExpiryReads)

  const orders = await listStarsOrders(db, owner)
  assert.ok(orders.some((item) => item.orderId === linked.orderId))
  assert.ok(orders.every((item) => !('telegramId' in item)))
  const [state] = await db`
    SELECT free_readings_balance,
      (SELECT COUNT(*)::int FROM telegram_credit_transactions WHERE telegram_id = ${owner}) AS credit_operations,
      (SELECT SUM(remaining_credits)::int FROM telegram_stars_orders WHERE telegram_id = ${owner}) AS remaining
    FROM telegram_users WHERE telegram_id = ${owner}
  `
  assert.deepEqual(state, { free_readings_balance: 1, credit_operations: 0, remaining: 0 })

  // Exercise a late confirmation in-process, then replay the original order request.
  await confirmTelegramStarsPurchase(db, {
    orderId: order.orderId, telegramId: owner, amount: 1, currency: 'XTR', chargeId: 'fixture-late-payment',
  })
  const paid = await place('initial')
  assert.equal(paid.status, 'paid')
  assert.equal(paid.invoiceUrl, null)
  assert.equal(paid.orderId, order.orderId)
  assert.equal(calls.length, beforeExpiryReads)
}
