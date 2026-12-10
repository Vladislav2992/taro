import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import postgres from 'postgres'
import { createJiti } from 'jiti'

function diagnostics(t) {
  return async (scenario, pool, run) => {
    const started = performance.now()
    let step = 'start'
    const log = (message) => t.diagnostic(`${scenario} [${pool}] ${message}`)
    const mark = (name) => {
      step = name
      log(`${name} (+${(performance.now() - started).toFixed(0)} ms)`)
    }
    mark('start')
    try {
      const result = await run(mark, log)
      mark('finished')
      return result
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'unknown'
      log(`failed at ${step}, code ${code}, total ${(performance.now() - started).toFixed(0)} ms`)
      if (code === 'CONNECT_TIMEOUT') {
        throw Object.assign(new Error(`${scenario}: connection timed out at ${step}`), { code })
      }
      throw error
    }
  }
}

export async function testStarsWebhookPersistence(db, databaseUrl, schema, t, closeFixturePools) {
  const stage = diagnostics(t)
  const selection = process.env.TARO_TEST_WEBHOOK_ONLY === '1' ? process.env.TARO_TEST_WEBHOOK_SCENARIO : undefined
  if (selection && !['pool-load', 'lock-replay', 'checkout-decisions'].includes(selection)) {
    throw new Error('Unknown webhook scenario. Supported filters: pool-load, lock-replay, checkout-decisions.')
  }
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } = await jiti.import('../server/utils/telegram-stars-checkout.ts')
  const { confirmTelegramStarsPurchase } = await jiti.import('../server/utils/telegram-credits.ts')
  const { archiveTelegramPaymentIncident, processTelegramWebhookUpdate } = await jiti.import('../server/utils/telegram-stars-webhook.ts')
  const orderId = randomUUID()
  const expiredId = randomUUID()
  const rivalId = randomUUID()
  const blockedId = randomUUID()
  await stage('fixtures', 'integration', async (mark) => {
    mark('acquire connection and apply incident migration')
    const migration = await readFile(new URL('../server/database/migrations/20261202_telegram_stars_webhook_incidents.sql', import.meta.url), 'utf8')
    await db.begin((tx) => tx.unsafe(migration.replace(/^BEGIN;\s*/, '').replace(/\s*COMMIT;\s*$/, '')).simple())

    await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance)
      VALUES ('10001', 'webhook-owner', 0), ('10002', 'webhook-other', 0)`
    await db`
      INSERT INTO telegram_stars_orders
        (order_id, telegram_id, request_key, package_id, credits, amount_xtr, created_at, expires_at)
      VALUES
        (${orderId}, '10001', 'webhook', 'medium', 3, 1, NOW(), NOW() + interval '1 hour'),
        (${expiredId}, '10001', 'webhook-expired', 'single', 1, 1, NOW() - interval '2 hours', NOW() - interval '1 hour'),
        (${rivalId}, '10002', 'webhook-other', 'single', 1, 1, NOW(), NOW() + interval '1 hour'),
        (${blockedId}, '10002', 'webhook-blocked', 'single', 1, 1, NOW(), NOW() + interval '1 hour')
    `
  })
  const query = { orderId, telegramId: '10001', amount: 1, currency: 'XTR', id: 'webhook-query' }
  const load = async () => {
    const baseline = await stage('load preparation', 'integration', async (mark) => {
      mark('reopen expired fixture and close idle fixture pools')
      await db`UPDATE telegram_stars_orders SET expires_at = NOW() + interval '1 hour' WHERE order_id = ${expiredId}`
      const settings = await readTimeoutSettings(db)
      await closeFixturePools()
      return settings
    })
    await measureCheckoutUnderLoad(databaseUrl, schema, expiredId, approveTelegramStarsCheckout, runTelegramCheckoutWithBudget, query, stage, baseline)
  }
  if (selection === 'pool-load') {
    await load()
    return
  }
  const dependencies = {
    approve: (input) => approveTelegramStarsCheckout(db, input),
    answer: async () => { assert.fail('Unexpected checkout answer') },
    confirm: (payment) => confirmTelegramStarsPurchase(db, payment),
    archive: (incident) => archiveTelegramPaymentIncident(db, incident),
  }
  const testLockReplay = () => stage('intentional lock, rollback and lost answer', 'integration', (mark, log) =>
    testLockedCheckout(db, { ...query, orderId: blockedId, telegramId: '10002', id: 'blocked-query' },
      approveTelegramStarsCheckout, processTelegramWebhookUpdate, dependencies, mark, log))
  if (selection === 'lock-replay') {
    await testLockReplay()
    return
  }
  const { accepted, competing } = await stage('checkout validation, competing IDs and replay', 'integration', async (mark) => {
    mark('acquire connection and validate checkout')
    for (const overrides of [{ orderId: randomUUID() }, { orderId: expiredId }, { telegramId: '10002' }, { amount: 2 }, { currency: 'USD' }]) {
      assert.equal(await approveTelegramStarsCheckout(db, { ...query, ...overrides }), false)
    }

    const competing = { ...query, id: 'webhook-competing-query' }
    const requests = [query, competing]
    mark('acquire concurrent connections and submit competing checkout IDs')
    const decisions = await Promise.allSettled(requests.map((input) => approveTelegramStarsCheckout(db, input)))
    assert.equal(decisions.filter((decision) => decision.status === 'fulfilled' && decision.value === true).length, 1)
    const accepted = requests[decisions.findIndex((decision) => decision.status === 'fulfilled' && decision.value === true)]
    for (const [i, decision] of decisions.entries()) {
      if (decision.status === 'rejected') {
        assert.equal(decision.reason.code, '55P03')
        assert.equal(await approveTelegramStarsCheckout(db, requests[i]), false)
      }
    }
    mark('verify committed decision and replay')
    const [approved] = await db`
      SELECT status, pre_checkout_query_id, remaining_credits FROM telegram_stars_orders WHERE order_id = ${orderId}
    `
    assert.deepEqual(approved, { status: 'checkout_approved', pre_checkout_query_id: accepted.id, remaining_credits: 0 })
    assert.deepEqual(await Promise.all([
      approveTelegramStarsCheckout(db, accepted), approveTelegramStarsCheckout(db, accepted),
    ]), [true, true])
    const [beforePayment] = await db`
      SELECT free_readings_balance,
        (SELECT COUNT(*)::int FROM telegram_credit_transactions WHERE telegram_id = '10001') AS credit_operations
      FROM telegram_users WHERE telegram_id = '10001'
    `
    assert.deepEqual(beforePayment, { free_readings_balance: 0, credit_operations: 0 })
    await db`UPDATE telegram_stars_orders SET created_at = NOW() - interval '2 hours', expires_at = NOW() - interval '1 hour'
      WHERE order_id = ${orderId}`
    return { accepted, competing }
  })

  if (selection === 'checkout-decisions') return
  await testLockReplay()
  await stage('payment replay and incident journal', 'integration', async (mark) => {
    mark('acquire concurrent connections and confirm payment')
    const payment = { invoice_payload: orderId, currency: 'XTR', total_amount: 1, telegram_payment_charge_id: 'webhook-charge' }
    const success = { update_id: 1001, message: { from: { id: 10001 }, successful_payment: payment } }
    await Promise.all([processTelegramWebhookUpdate(success, dependencies), processTelegramWebhookUpdate(success, dependencies)])
    await processTelegramWebhookUpdate(success, dependencies)

    assert.equal(await approveTelegramStarsCheckout(db, { ...accepted, orderId: rivalId, telegramId: '10002' }), false)
    assert.equal(await approveTelegramStarsCheckout(db, { ...competing, orderId: rivalId, telegramId: '10002', id: 'rival-query' }), true)
    mark('archive conflicts and verify balances and journal')
    const conflict = { update_id: 1002, message: { from: { id: 10002 }, successful_payment: { ...payment, invoice_payload: rivalId } } }
    await processTelegramWebhookUpdate(conflict, dependencies)
    await processTelegramWebhookUpdate(conflict, dependencies)
    await processTelegramWebhookUpdate({ update_id: 1003, message: { refunded_payment: payment } }, dependencies)
    const rows = await db`
      SELECT o.telegram_id, o.status, o.remaining_credits, u.free_readings_balance, c.amount AS credited
      FROM telegram_stars_orders o JOIN telegram_users u USING (telegram_id)
      LEFT JOIN telegram_credit_transactions c ON c.stars_order_id = o.order_id AND c.operation_type = 'stars_purchase'
      WHERE o.order_id IN (${orderId}, ${rivalId}) ORDER BY o.telegram_id
    `
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { telegram_id: '10001', status: 'paid', remaining_credits: 3, free_readings_balance: 3, credited: 3 },
      { telegram_id: '10002', status: 'checkout_approved', remaining_credits: 0, free_readings_balance: 0, credited: null },
    ])
    const incidents = await db`
      SELECT kind, reason, evidence ->> 'chargeId' AS charge_id, evidence ->> 'orderId' AS order_id
      FROM telegram_stars_webhook_incidents ORDER BY update_id
    `
    assert.deepEqual(incidents.map((row) => ({ ...row })), [
      { kind: 'successful_payment', reason: 'charge_reused', charge_id: 'webhook-charge', order_id: rivalId },
      { kind: 'refunded_payment', reason: 'refund_requires_reconciliation', charge_id: 'webhook-charge', order_id: orderId },
    ])
  })
  await t.test('checkout throughput under a saturated pool', load)
}

async function testLockedCheckout(db, query, approveCheckout, processUpdate, dependencies, mark, log) {
  let locked
  let release
  const ready = new Promise((resolve) => { locked = resolve })
  const hold = new Promise((resolve) => { release = resolve })
  mark('acquire holder connection and lock order')
  const holder = db.begin(async (tx) => {
    await tx`SELECT 1 FROM telegram_stars_orders WHERE order_id = ${query.orderId} FOR UPDATE`
    locked()
    await hold
  })
  const update = { update_id: 1004, pre_checkout_query: {
    id: query.id, from: { id: Number(query.telegramId) }, invoice_payload: query.orderId,
    currency: query.currency, total_amount: query.amount,
  } }
  let sqlState
  const started = performance.now()
  try {
    await Promise.race([ready, holder])
    mark('acquire contender connection and wait for lock timeout')
    const contenderStarted = performance.now()
    await assert.rejects(processUpdate(update, {
      ...dependencies,
      approve: async (input) => {
        try {
          return await approveCheckout(db, input)
        } catch (error) {
          sqlState = error.code
          throw error
        }
      },
    }), { statusCode: 503 })
    assert.equal(sqlState, '55P03')
    log(`contender SQL and rollback ${(performance.now() - contenderStarted).toFixed(0)} ms`)
    const [row] = await db`SELECT status, pre_checkout_query_id, remaining_credits FROM telegram_stars_orders
      WHERE order_id = ${query.orderId}`
    assert.deepEqual(row, { status: 'pending', pre_checkout_query_id: null, remaining_credits: 0 })
    log(`blocked checkout and rollback ${(performance.now() - started).toFixed(0)} ms including holder readiness and state check`)
  } finally {
    release()
    await holder
    log('holder committed and released connection')
  }
  mark('acquire connections and replay same checkout ID')
  const retries = await Promise.allSettled([approveCheckout(db, query), approveCheckout(db, query)])
  assert.ok(retries.some((result) => result.status === 'fulfilled' && result.value === true))
  for (const result of retries) {
    if (result.status === 'fulfilled') assert.equal(result.value, true)
    else {
      assert.equal(result.reason.code, '55P03')
      assert.equal(await approveCheckout(db, query), true)
    }
  }
  const [approved] = await db`
    SELECT status, pre_checkout_query_id, remaining_credits FROM telegram_stars_orders WHERE order_id = ${query.orderId}
  `
  assert.deepEqual(approved, { status: 'checkout_approved', pre_checkout_query_id: query.id, remaining_credits: 0 })
  mark('replay after simulated lost Bot API answer')
  const answers = []
  const replay = { ...dependencies, answer: async (...answer) => {
    answers.push(answer)
    if (answers.length === 1) throw new Error('simulated lost Telegram answer')
  } }
  await assert.rejects(processUpdate(update, replay), /lost Telegram answer/)
  await processUpdate(update, replay)
  assert.deepEqual(answers, [[query.id, true], [query.id, true]])
}

function readTimeoutSettings(sql) {
  return sql`
    SELECT current_setting('lock_timeout') AS lock_timeout,
      current_setting('statement_timeout') AS statement_timeout,
      current_setting('idle_in_transaction_session_timeout') AS idle_timeout
  `
}

async function measureCheckoutUnderLoad(databaseUrl, schema, orderId, approveCheckout, runWithBudget, query, stage, baseline) {
  const shared = postgres(databaseUrl, { max: 5, prepare: false })
  const isolated = postgres(databaseUrl, { max: 1, connect_timeout: 2, prepare: false })
  let resume
  const hold = new Promise((resolve) => { resume = resolve })
  const readiness = Array.from({ length: 5 }, () => {
    let ready
    const promise = new Promise((resolve) => { ready = resolve })
    return { promise, ready }
  })
  const readers = readiness.map(({ ready }) => shared.begin(async (tx) => {
    await tx`SELECT 1`
    ready()
    await hold
  }))
  const transactions = Promise.all(readers)
  let queuedProbe
  let loadCompleted = false
  try {
    await stage('load preparation', 'shared, max=5', async (mark) => {
      mark('acquire 5 connections and begin simulated readings')
      await Promise.race([Promise.all(readiness.map(({ promise }) => promise)), transactions])
      mark('5 transactions active; no explicit reservations')
    })
    let probeStarted = false
    const probeStart = performance.now()
    queuedProbe = shared.begin(async () => {
      probeStarted = true
      return performance.now() - probeStart
    })
    // A fast rejection must be observed even if the checkout fails first.
    void queuedProbe.catch(() => {})

    await stage('cold checkout under load', 'checkout, max=1, connect_timeout=2s', async (mark, log) => {
      let commitStarted
      let abortedPool
      mark('acquire cold checkout connection')
      const connectionStarted = performance.now()
      try {
        const approved = await runWithBudget(async (signal) => {
          const abort = () => {
            log('database deadline reached; closing checkout pool')
            abortedPool = isolated.end({ timeout: 0 })
          }
          signal.addEventListener('abort', abort, { once: true })
          try {
            const reserved = await isolated.reserve()
            reserved.release()
            log(`cold connection acquired and released from reservation in ${(performance.now() - connectionStarted).toFixed(0)} ms`)
            signal.throwIfAborted()
            const scoped = {
              begin: async (run) => {
                let transactionOpened = false
                const txStarted = performance.now()
                mark('BEGIN')
                try {
                  return await isolated.begin(async (tx) => {
                    transactionOpened = true
                    log(`BEGIN round trip ${(performance.now() - txStarted).toFixed(0)} ms`)
                    mark('set temporary schema')
                    const schemaStarted = performance.now()
                    await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
                    log(`schema setup ${(performance.now() - schemaStarted).toFixed(0)} ms`)
                    mark('execute checkout SQL')
                    try {
                      const result = await run(async (strings, ...values) => {
                        const started = performance.now()
                        const name = strings[0].includes('set_config') ? 'configure timeouts'
                          : strings[0].includes('WITH candidate') ? 'lock, validate and update' : 'read replay'
                        try { return await tx(strings, ...values) }
                        finally { log(`${name} round trip ${(performance.now() - started).toFixed(0)} ms`) }
                      })
                      commitStarted = performance.now()
                      mark('COMMIT')
                      return result
                    } catch (error) {
                      mark('checkout SQL failed; rolling back')
                      throw error
                    }
                  })
                } catch (error) {
                  if (transactionOpened) log(`transaction rejected and connection released after ${(performance.now() - txStarted).toFixed(0)} ms`)
                  throw error
                }
              },
            }
            return await approveCheckout(scoped, { ...query, orderId, id: 'load-query' }, signal)
          } finally {
            signal.removeEventListener('abort', abort)
            await abortedPool
          }
        })
        assert.equal(approved, true)
        assert.equal(probeStarted, false, 'All reading pool slots should remain occupied')
        log(`COMMIT round trip ${(performance.now() - commitStarted).toFixed(0)} ms; checkout connection returned`)
      } finally {
        await abortedPool
      }
    })

    await stage('post-checkout settings', 'warm checkout', async (mark) => {
      mark('query settings after checkout; no probe before cold measurement')
      assert.deepEqual(await readTimeoutSettings(isolated), baseline)
    })
    loadCompleted = true
  } finally {
    await stage('release simulated readings and close test pools', 'shared + checkout', async (mark, log) => {
      resume()
      mark('commit reading transactions and release connections')
      const watchdog = setTimeout(() => { void shared.end({ timeout: 0 }).catch(() => {}) }, 30_000)
      let settled
      try {
        settled = await Promise.allSettled([queuedProbe, ...readers])
      } finally {
        clearTimeout(watchdog)
        await Promise.all([shared.end({ timeout: 5 }), isolated.end({ timeout: 5 })])
      }
      const [probe, ...readerResults] = settled
      mark('both load pools closed')
      if (probe.status === 'fulfilled' && queuedProbe) log(`shared queued connection + BEGIN ${probe.value.toFixed(0)} ms`)
      const failedReader = readerResults.find((result) => result.status === 'rejected')
      if (failedReader) log('simulated readings failed before release')
      if (loadCompleted && failedReader) throw failedReader.reason
      if (loadCompleted && probe.status === 'rejected') throw probe.reason
    })
  }
}
