import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createJiti } from 'jiti'

export async function testStarsRefundPersistence(db, t) {
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { requestStarsRefund, finalizeStarsRefund } = await jiti.import('../server/utils/telegram-stars-refunds.ts')
  const { confirmTelegramStarsPurchase, applyTelegramCredit, refundTelegramReading, getAvailableTelegramCreditBalance,
    completeTelegramReading } = await jiti.import('../server/utils/telegram-credits.ts')
  const { reconcileStars } = await jiti.import('../server/utils/telegram-stars-reconciliation.ts')
  let user = 1000
  async function fixture(bonus = 0) {
    const telegramId = String(++user)
    await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance)
      VALUES (${telegramId}, ${'refund' + telegramId}, ${bonus})`
    const add = async (credits = 3) => {
      const orderId = randomUUID()
      const chargeId = 'charge-' + orderId
      await db`
        INSERT INTO telegram_stars_orders
          (order_id, telegram_id, request_key, package_id, credits, amount_xtr, status, pre_checkout_query_id, expires_at)
        VALUES (${orderId}, ${telegramId}, ${orderId}, 'medium', ${credits}, 1, 'checkout_approved', ${'checkout-' + orderId}, NOW() + interval '1 hour')
      `
      const payment = { orderId, telegramId, amount: 1, currency: 'XTR', chargeId }
      await confirmTelegramStarsPurchase(db, payment)
      return payment
    }
    const spend = async () => {
      const readingId = randomUUID()
      await applyTelegramCredit(db, telegramId, -1, 'free_credit_spend', `spend:${telegramId}:${readingId}`, readingId)
      return readingId
    }
    const balance = () => getAvailableTelegramCreditBalance(db, telegramId)
    const view = async (payment) => (await db`SELECT status, remaining_credits FROM telegram_stars_orders WHERE order_id = ${payment.orderId}`)[0]
    const journal = async (payment) => [...await db`SELECT amount FROM telegram_credit_transactions
      WHERE stars_order_id = ${payment.orderId} AND operation_type = 'stars_refund'`]
    return { telegramId, add, spend, balance, view, journal }
  }
  await t.test('dry-run, parallel execution, webhook before API answer and immutable balance on replay', async () => {
    const f = await fixture(2)
    const original = await f.add()
    const other = await f.add(1)
    let entered
    const started = new Promise((resolve) => { entered = resolve })
    let release
    const waiting = new Promise((resolve) => { release = resolve })
    const token = randomUUID()
    const fail = async () => assert.fail('unexpected dispatch')
    assert.equal((await requestStarsRefund(db, original.orderId, 'operator', false, fail)).status, 'eligible')
    const running = requestStarsRefund(db, original.orderId, 'operator', true, async () => {
      entered()
      await waiting
      return 'confirmed'
    }, token)
    await Promise.race([started, running.then(() => assert.fail('API was not invoked'))])
    try {
      assert.equal(await f.balance(), 3)
      assert.equal((await requestStarsRefund(db, original.orderId, 'operator', true, fail, token)).status, 'refund_pending')
      assert.equal((await finalizeStarsRefund(db, original)).applied, true)
    } finally { release() }
    assert.equal((await running).status, 'refunded')
    assert.equal((await requestStarsRefund(db, original.orderId, 'operator', true, fail, token)).status, 'refunded')
    await confirmTelegramStarsPurchase(db, original)
    assert.equal(await f.balance(), 3)
    assert.deepEqual(await f.journal(original), [{ amount: -3 }])
    assert.deepEqual(await f.view(other), { status: 'paid', remaining_credits: 1 })
  })

  await t.test('partially and fully used external returns and compensation after refund', async () => {
    const f = await fixture()
    const partial = await f.add()
    const reading = await f.spend()
    assert.equal((await requestStarsRefund(db, partial.orderId, 'operator', true, async () => assert.fail())).status, 'ineligible')
    for (const change of [{ amount: 99 }, { currency: 'USD' }, { telegramId: '9999' }, { orderId: randomUUID() }, { chargeId: 'unknown' }]) {
      await assert.rejects(finalizeStarsRefund(db, { ...partial, ...change }), { name: 'TelegramStarsPaymentConflictError' })
    }
    await finalizeStarsRefund(db, partial)
    assert.equal((await refundTelegramReading(db, f.telegramId, reading)).refunded, false)
    assert.equal((await refundTelegramReading(db, f.telegramId, reading)).refunded, false)
    const complete = await f.add(1)
    const finishedReading = await f.spend()
    const outcome = await finalizeStarsRefund(db, complete)
    assert.equal(outcome.applied, true)
    await completeTelegramReading(db, f.telegramId, finishedReading, 'fixture')
    assert.equal(await f.balance(), 0)
    assert.deepEqual(await f.journal(partial), [{ amount: -2 }])
    assert.deepEqual(await f.journal(complete), [{ amount: 0 }])
  })

  await t.test('uncertain dispatch stays reserved, rejection releases and reconciliation is idempotent', async () => {
    const f = await fixture()
    const payment = await f.add()
    const token = randomUUID()
    assert.equal((await requestStarsRefund(db, payment.orderId, 'operator', true, async () => 'rejected', token)).status, 'rejected')
    assert.equal(await f.balance(), 3)
    assert.equal((await requestStarsRefund(db, payment.orderId, 'operator', true, async () => assert.fail(), token)).status, 'rejected')
    assert.equal((await requestStarsRefund(db, payment.orderId, 'operator', true, async () => { throw new Error('timeout') })).status, 'refund_pending')
    assert.equal(await f.balance(), 0)
    const ledger = { transactions: [{ id: payment.chargeId, amount: 1, date: 1,
      receiver: { type: 'user', transaction_type: 'invoice_payment', user: { id: Number(f.telegramId) } } }],
    exhausted: false, stable: false, failed: false }
    const dry = await reconcileStars(db, ledger, false)
    assert.equal(dry.confirmedRefunds, 1)
    assert.equal(dry.complete, false)
    assert.equal((await f.view(payment)).status, 'refund_pending')
    const conflict = { ...ledger, transactions: [{ ...ledger.transactions[0],
      receiver: { ...ledger.transactions[0].receiver, user: { id: 9999 } } }] }
    assert.equal((await reconcileStars(db, conflict, true)).finalizedRefunds, 0)
    await reconcileStars(db, conflict, true)
    const [incident] = await db`SELECT count(*)::int AS count FROM telegram_stars_reconciliation_incidents
      WHERE order_id = ${payment.orderId} AND reason = 'owner_mismatch'`
    assert.equal(incident.count, 1)
    assert.equal((await f.view(payment)).status, 'refund_pending')
    assert.equal((await reconcileStars(db, ledger, true)).finalizedRefunds, 1)
    assert.equal((await reconcileStars(db, ledger, true)).finalizedRefunds, 0)
    assert.deepEqual(await f.journal(payment), [{ amount: -3 }])
  })

  await t.test('compensation of a reserved credit stays reserved and a competing spend cannot double consume', async () => {
    const f = await fixture()
    const p = await f.add()
    const reading = await f.spend()
    // A legacy/manual reservation lets this exercise the compensation branch with an outstanding debit.
    await db`UPDATE telegram_stars_orders SET status = 'refund_pending' WHERE order_id = ${p.orderId}`
    assert.equal((await refundTelegramReading(db, f.telegramId, reading)).refunded, true)
    assert.equal(await f.balance(), 0)
    const results = await Promise.allSettled([f.spend(), finalizeStarsRefund(db, p)])
    assert.equal(results[0].status, 'rejected')
    assert.equal(results[1].status, 'fulfilled')
    assert.deepEqual(await f.journal(p), [{ amount: -3 }])
  })

  await t.test('crash before dispatch can resume with the same key, failure after API success cannot dispatch again', async () => {
    const f = await fixture()
    const payment = await f.add()
    const key = randomUUID()
    const noDispatch = () => { throw new Error('worker stopped before claim') }
    noDispatch.begin = db.begin
    let calls = 0
    const confirm = async () => { calls++; return 'confirmed' }
    await assert.rejects(requestStarsRefund(noDispatch, payment.orderId, 'operator', true, confirm, key), /before claim/)
    assert.equal((await requestStarsRefund(db, payment.orderId, 'operator', false, confirm)).attemptState, 'reserved')
    assert.equal(calls, 0)
    const broken = (...args) => db(...args)
    let transaction = 0
    broken.begin = (run) => ++transaction === 1 ? db.begin(run) : Promise.reject(new Error('finalization unavailable'))
    await assert.rejects(requestStarsRefund(broken, payment.orderId, 'operator', true, confirm, key), /finalization unavailable/)
    assert.equal((await f.view(payment)).status, 'refund_pending')
    assert.equal((await requestStarsRefund(db, payment.orderId, 'operator', true, confirm, key)).status, 'refund_pending')
    assert.equal(calls, 1)
    await finalizeStarsRefund(db, payment)
    assert.equal(await f.balance(), 0)
    assert.deepEqual(await f.journal(payment), [{ amount: -3 }])
  })

  await t.test('voluntary refund and concurrent debit, purchase and referral serialize on the user', async () => {
    const f = await fixture()
    const original = await f.add(1)
    const [refund, spend, purchase, reward] = await Promise.allSettled([
      requestStarsRefund(db, original.orderId, 'operator', true, async () => 'confirmed'),
      f.spend(),
      f.add(1),
      applyTelegramCredit(db, f.telegramId, 1, 'referral_reward', randomUUID()),
    ])
    for (const result of [refund, purchase, reward]) assert.equal(result.status, 'fulfilled')
    const removed = (await f.journal(original))[0]?.amount ?? 0
    assert.equal(await f.balance(), 3 + removed - Number(spend.status === 'fulfilled'))
    assert.ok(await f.balance() >= 0)
    assert.equal((await f.view(original)).status, removed === -1 ? 'refunded' : 'paid')
  })
}
