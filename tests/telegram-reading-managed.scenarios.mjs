import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createJiti } from 'jiti'

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

function injectTransactionFailure(db, faults) {
  const sql = (...args) => db(...args)
  let count = 0
  sql.begin = async (work) => {
    const fault = faults[++count]
    if (fault === 'unreachable') throw new Error('database unavailable')
    const value = await db.begin(async (tx) => {
      const result = await work(tx)
      if (fault === 'rollback') throw new Error('connection interrupted before COMMIT')
      return result
    })
    if (fault === 'commit') throw new Error('COMMIT acknowledgement lost')
    return value
  }
  return sql
}

export async function testManagedTelegramReadings(db, url, schema, t, focused) {
  const scenario = (id, name, ...args) => !focused || focused === id ? t.test(name, ...args) : undefined
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const {
    applyTelegramCredit, confirmTelegramStarsPurchase, getAvailableTelegramCreditBalance,
    TelegramCreditBalanceError, TelegramReadingIdConflictError,
  } = await jiti.import('../server/utils/telegram-credits.ts')
  const {
    completeTelegramReadingAttempt, expireTelegramReadingAttempt, failTelegramReadingAttempt,
    getTelegramReadingOutcome, runTelegramReadingAttempt,
    TelegramLegacyReadingPendingError, TelegramReadingUnavailableError,
  } = await jiti.import('../server/utils/telegram-reading-attempts.ts')
  const { finalizeStarsRefund } = await jiti.import('../server/utils/telegram-stars-refunds.ts')
  const addUser = (id, balance = 0) => db`
    INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES (${id}, ${id}, ${balance})
  `
  const balance = (user) => getAvailableTelegramCreditBalance(db, user)
  const attempt = async (id) => (await db`SELECT * FROM telegram_readings WHERE reading_id = ${id}`)[0]
  const journal = async (user, id) => [...await db`
    SELECT operation_type, stars_order_id, compensation_skipped_at FROM telegram_credit_transactions
    WHERE telegram_id = ${user} AND source_id = ${id} ORDER BY id
  `]
  let unexpectedAICalls = 0
  const noAI = () => {
    unexpectedAICalls += 1
    return brokenAI()
  }
  const mockAI = async () => 'mock interpretation'
  const brokenAI = async () => { throw new Error('mock AI failure') }
  t.after(() => assert.equal(unexpectedAICalls, 0, 'Requests without ownership must not call AI'))
  const purchase = async (telegramId, credits = 1, pending = false, sql = db) => {
    const orderId = randomUUID()
    const chargeId = randomUUID()
    await sql`INSERT INTO telegram_stars_orders
      (order_id, telegram_id, request_key, package_id, credits, amount_xtr, status, pre_checkout_query_id, expires_at)
      VALUES (${orderId}, ${telegramId}, ${orderId}, 'test', ${credits}, 1,
        ${pending ? 'pending' : 'checkout_approved'}, ${pending ? null : orderId}, clock_timestamp() + interval '1 hour')`
    const evidence = { orderId, telegramId, amount: 1, currency: 'XTR', chargeId }
    if (!pending) await confirmTelegramStarsPurchase(sql, evidence)
    return evidence
  }
  const forceExpiry = (id) => db.begin(async (tx) => {
    // Isolated fixture only. Production never shortens or renews an active lease.
    await tx`ALTER TABLE telegram_readings DISABLE TRIGGER telegram_reading_guard_generation_transition`
    await tx`UPDATE telegram_readings SET lease_expires_at = clock_timestamp() - interval '1 second' WHERE reading_id = ${id}`
    await tx`ALTER TABLE telegram_readings ENABLE TRIGGER telegram_reading_guard_generation_transition`
  })

  await scenario('reservation', 'managed reservations serialize UUID aliases, global ownership and spending', async () => {
    const user = 'managed-reservation'
    const rival = 'managed-rival'
    await addUser(user, 2)
    await addUser(rival, 1)
    const id = 'abcdefaa-abcd-4abc-8abc-abcdefabcdef'
    let calls = 0
    const countAI = () => { calls += 1; return mockAI() }
    const competing = await Promise.allSettled([
      runTelegramReadingAttempt(db, user, id, countAI),
      runTelegramReadingAttempt(db, user, id.toUpperCase(), countAI),
      runTelegramReadingAttempt(db, rival, id, countAI),
    ])
    assert.equal(calls, 1)
    assert.equal(competing.filter(({ status, value }) => status === 'fulfilled' && value.status === 'completed').length >= 1, true)
    const stored = await attempt(id)
    const other = stored.telegram_id === user ? rival : user
    assert.equal((await journal(stored.telegram_id, id)).length, 1)
    assert.equal((await journal(other, id)).length, 0)
    assert.equal(competing.filter(({ reason }) => reason instanceof TelegramReadingIdConflictError).length,
      stored.telegram_id === user ? 1 : 2)
    assert.equal((await runTelegramReadingAttempt(db, stored.telegram_id, id, noAI)).interpretation, 'mock interpretation')
    const single = 'managed-single-credit'
    await addUser(single, 1)
    const ids = [randomUUID(), randomUUID()]
    const results = await Promise.allSettled(ids.map((uuid) => runTelegramReadingAttempt(db, single, uuid, mockAI)))
    assert.equal(results.filter(({ status }) => status === 'fulfilled').length, 1)
    assert.equal(results.filter(({ reason }) => reason instanceof TelegramCreditBalanceError).length, 1)
    assert.equal(await attempt(ids[results.findIndex(({ status }) => status === 'rejected')]), undefined)
    const legacy = randomUUID()
    await applyTelegramCredit(db, user, -1, 'free_credit_spend', `spend:${user}:${legacy}`, legacy)
    await assert.rejects(runTelegramReadingAttempt(db, user, legacy, noAI), TelegramLegacyReadingPendingError)
    assert.equal(await attempt(legacy), undefined)
  })

  await scenario('fencing', 'lease fencing, terminal guard and success versus compensation', async (test) => {
    const user = 'managed-fencing'
    await addUser(user, 2)
    const id = randomUUID()
    const entered = deferred()
    const release = deferred()
    const running = runTelegramReadingAttempt(db, user, id, async () => {
      entered.resolve()
      await release.promise
      return 'late answer'
    })
    let lateResult
    try {
      await Promise.race([entered.promise, running])
      const { generation_owner: token } = await attempt(id)
      assert.equal((await runTelegramReadingAttempt(db, user, id.toUpperCase(), noAI)).status, 'processing')
      assert.equal((await attempt(id)).generation_owner, token)
      assert.equal((await completeTelegramReadingAttempt(db, user, id, randomUUID(), 'wrong')).status, 'processing')
      assert.equal((await expireTelegramReadingAttempt(db, user, id)).status, 'processing')
      await forceExpiry(id)
      assert.equal((await completeTelegramReadingAttempt(db, user, id, token, 'expired')).status, 'processing')
      const closed = await Promise.allSettled([expireTelegramReadingAttempt(db, user, id), expireTelegramReadingAttempt(db, user, id)])
      for (const result of closed) {
        if (result.status === 'fulfilled') assert.equal(result.value.reason, 'lease_expired')
        else {
          assert.ok(result.reason instanceof TelegramReadingUnavailableError)
          const contention = result.reason.cause?.errors?.some((error) => error?.code === '55P03')
          assert.ok(contention, 'Only the competing lock timeout is expected')
        }
      }
      assert.equal((await getTelegramReadingOutcome(db, user, id)).reason, 'lease_expired')
      test.diagnostic(`expiry contenders: ${closed.map((result) => result.status).join(',')}`)
      assert.equal((await journal(user, id)).length, 2)
      await assert.rejects(db`UPDATE telegram_readings SET generation_state = 'processing',
        generation_owner = ${token}, lease_expires_at = clock_timestamp() + interval '1 minute',
        finalized_at = NULL, failure_reason = NULL WHERE reading_id = ${id}`, { code: '23514' })
    } finally {
      release.resolve()
      const settled = await Promise.allSettled([running])
      lateResult = settled[0]
    }
    assert.equal(lateResult.status, 'fulfilled')
    assert.equal(lateResult.value.reason, 'lease_expired')
    assert.equal(await balance(user), 2)

    const raceId = randomUUID()
    const race = await runTelegramReadingAttempt(db, user, raceId, async () => {
      const { generation_owner: token } = await attempt(raceId)
      const outcomes = await Promise.all([
        completeTelegramReadingAttempt(db, user, raceId, token, 'winning text'),
        failTelegramReadingAttempt(db, user, raceId, token),
      ])
      assert.equal(outcomes[0].status, outcomes[1].status)
      return 'second finalization'
    })
    const credits = await journal(user, raceId)
    assert.equal(race.status === 'completed' ? race.interpretation : race.reason,
      credits.length === 1 ? 'winning text' : 'generation_failed')
  })

  await scenario('commit', 'COMMIT ambiguity is resolved from PostgreSQL and SQL retry does not replay AI', async (test) => {
    const user = 'managed-ambiguity'
    await addUser(user, 8)
    for (const [faults, fail] of [
      [{ 1: 'commit' }, false], [{ 2: 'commit' }, false], [{ 2: 'rollback' }, false],
      [{ 2: 'commit' }, true], [{ 2: 'rollback' }, true],
    ]) {
      let calls = 0
      const id = randomUUID()
      const started = performance.now()
      let result
      try {
        result = await runTelegramReadingAttempt(injectTransactionFailure(db, faults), user, id, async () => {
          calls += 1
          return fail ? brokenAI() : mockAI()
        })
      } catch (error) {
        try {
          const row = await attempt(id)
          const entries = await journal(user, id)
          test.diagnostic(`fault ${JSON.stringify(faults)}: state=${row?.generation_state ?? 'absent'}, journal=${entries.length}, AI calls=${calls}`)
        } catch {
          test.diagnostic('Fault outcome could not be read from the database')
        }
        throw error
      } finally {
        test.diagnostic(`fault ${JSON.stringify(faults)}, AI failure=${fail}: ${Math.round(performance.now() - started)} ms`)
      }
      assert.equal(calls, 1)
      assert.equal(result.status, fail ? 'refunded' : 'completed')
      assert.equal((await attempt(id)).generation_state, fail ? 'failed' : 'completed')
      assert.equal((await journal(user, id)).length, fail ? 2 : 1)
    }
    const rolledBack = randomUUID()
    await assert.rejects(runTelegramReadingAttempt(injectTransactionFailure(db, { 1: 'rollback' }), user, rolledBack, noAI),
      TelegramReadingUnavailableError)
    assert.equal(await attempt(rolledBack), undefined)
    assert.deepEqual(await journal(user, rolledBack), [])
    const expiredBeforeAI = randomUUID()
    const expireAfterCommit = (...args) => db(...args)
    expireAfterCommit.begin = async (work) => {
      const value = await db.begin(work)
      await forceExpiry(expiredBeforeAI)
      return value
    }
    assert.equal((await runTelegramReadingAttempt(expireAfterCommit, user, expiredBeforeAI, noAI)).status, 'processing')
    assert.equal((await expireTelegramReadingAttempt(db, user, expiredBeforeAI)).reason, 'lease_expired')
    for (const generate of [mockAI, brokenAI]) {
      const interrupted = randomUUID()
      await assert.rejects(runTelegramReadingAttempt(injectTransactionFailure(db, { 2: 'unreachable', 3: 'unreachable' }),
        user, interrupted, generate), TelegramReadingUnavailableError)
      assert.equal((await getTelegramReadingOutcome(db, user, interrupted)).status, 'processing')
      assert.equal((await journal(user, interrupted)).length, 1)
      await forceExpiry(interrupted)
      assert.equal((await expireTelegramReadingAttempt(db, user, interrupted)).reason, 'lease_expired')
    }
  })

  await scenario('fencing', 'two lock timeouts preserve processing and the original debit', async (test) => {
    const user = 'managed-lock-timeout'
    await addUser(user, 1)
    const id = randomUUID()
    await applyTelegramCredit(db, user, -1, 'free_credit_spend', `spend:${user}:${id}`, id)
    await db`
      INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
      VALUES (${id}, ${user}, 'processing', ${randomUUID()}, clock_timestamp() - interval '1 second')
    `
    const ready = deferred()
    const release = deferred()
    const holder = db.begin(async (tx) => {
      await tx`SELECT 1 FROM telegram_users WHERE telegram_id = ${user} FOR UPDATE`
      ready.resolve()
      await release.promise
    })
    try {
      await Promise.race([ready.promise, holder])
      await assert.rejects(expireTelegramReadingAttempt(db, user, id), (error) => {
        assert.ok(error instanceof TelegramReadingUnavailableError)
        assert.deepEqual(error.cause.errors.map(({ code }) => code), ['55P03', '55P03'])
        return true
      })
      assert.equal((await attempt(id)).generation_state, 'processing')
      assert.equal((await journal(user, id)).length, 1)
      test.diagnostic('Two 400ms lock timeouts left processing with one debit and no compensation')
    } finally {
      release.resolve()
      await holder
    }
    assert.equal((await expireTelegramReadingAttempt(db, user, id)).reason, 'lease_expired')
    assert.equal((await journal(user, id)).length, 2)
  })

  await scenario('financial', 'managed financial effects preserve FIFO, refund disposition and first-success referral', async () => {
    const user = 'managed-stars'
    const inviter = 'managed-inviter'
    await addUser(user)
    await addUser(inviter)
    await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${user}, ${inviter})`
    const first = await purchase(user, 3)
    const second = await purchase(user)
    const failed = randomUUID()
    assert.equal((await runTelegramReadingAttempt(db, user, failed, brokenAI)).status, 'refunded')
    assert.deepEqual((await journal(user, failed)).map(({ stars_order_id }) => stars_order_id), [first.orderId, first.orderId])
    const pending = randomUUID()
    await runTelegramReadingAttempt(db, user, pending, async () => {
      await db`UPDATE telegram_stars_orders SET status = 'refund_pending' WHERE order_id = ${first.orderId}`
      return brokenAI()
    })
    assert.equal(await balance(user), 1)
    const returned = randomUUID()
    await runTelegramReadingAttempt(db, user, returned, async () => {
      await finalizeStarsRefund(db, second)
      return brokenAI()
    })
    const [debit] = await journal(user, returned)
    assert.ok(debit.compensation_skipped_at)
    assert.equal((await journal(user, returned)).length, 1)
    assert.equal(await balance(user), 0)

    const successRefund = await purchase(user)
    const successId = randomUUID()
    const result = await runTelegramReadingAttempt(db, user, successId, async () => {
      const { generation_owner: token } = await attempt(successId)
      await Promise.all([
        completeTelegramReadingAttempt(db, user, successId, token, 'result despite package refund'),
        finalizeStarsRefund(db, successRefund),
      ])
      return 'discarded duplicate result'
    })
    assert.equal(result.interpretation, 'result despite package refund')
    assert.equal((await journal(user, successId)).length, 1)

    const referred = 'managed-stars-referred'
    await addUser(referred, 2)
    await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${referred}, ${inviter})`
    const early = randomUUID()
    const late = randomUUID()
    await runTelegramReadingAttempt(db, referred, early, async () => {
      await runTelegramReadingAttempt(db, referred, late, mockAI)
      assert.equal(await balance(inviter), 2)
      return 'finished second'
    })
    assert.ok(Number((await attempt(late)).completion_order) < Number((await attempt(early)).completion_order))
    assert.equal(await balance(inviter), 2)
    const [reward] = await db`SELECT count(*)::int AS count FROM telegram_credit_transactions WHERE idempotency_key = ${`referral:${referred}`}`
    assert.equal(reward.count, 1)
  })

  await scenario('load', 'six simultaneous AI waits leave the five-connection main pool and checkout available', { timeout: 240_000 }, async (test) => {
    const applicationName = `managed-main-${randomUUID()}`
    const mainUrl = new URL(url)
    mainUrl.searchParams.set('options', `-c search_path=${schema}`)
    mainUrl.searchParams.set('application_name', applicationName)
    const checkoutUrl = new URL(url)
    checkoutUrl.searchParams.set('options', `-c search_path=${schema}`)
    const { useDatabase, withTelegramCheckoutDatabase } = await jiti.import('../server/utils/database.ts')
    const { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } = await jiti.import('../server/utils/telegram-stars-checkout.ts')
    const { processTelegramWebhookUpdate } = await jiti.import('../server/utils/telegram-stars-webhook.ts')
    const originalRuntimeConfig = Object.getOwnPropertyDescriptor(globalThis, 'useRuntimeConfig')
    let databaseUrl = mainUrl.href
    Object.defineProperty(globalThis, 'useRuntimeConfig', { configurable: true, value: () => ({ databaseUrl }) })
    test.after(() => {
      if (originalRuntimeConfig) Object.defineProperty(globalThis, 'useRuntimeConfig', originalRuntimeConfig)
      else delete globalThis.useRuntimeConfig
    })
    const main = useDatabase()
    assert.equal(main.options.max, 5)
    databaseUrl = checkoutUrl.href
    let phase = 'fixtures'
    const fixtureStarted = performance.now()
    const held = deferred()
    const entered = deferred()
    let checkoutPool
    let jobs = []
    let timer
    let passedChecks = false
    const abort = () => {
      held.resolve()
      void Promise.allSettled([main.end({ timeout: 0 }), checkoutPool?.end({ timeout: 0 })])
    }
    test.signal.addEventListener('abort', abort, { once: true })
    try {
      const user = '980001'
      const payer = '980002'
      await addUser(user, 6)
      await addUser(payer)
      const toCheckout = await purchase(payer, 1, true)
      const toPurchase = await purchase(payer, 1, true)
      await db`UPDATE telegram_stars_orders SET status = 'checkout_approved', pre_checkout_query_id = ${toPurchase.orderId}
        WHERE order_id = ${toPurchase.orderId}`
      const toRefund = await purchase(payer)
      test.diagnostic(`fixtures: ${Math.round(performance.now() - fixtureStarted)} ms`)
      const connected = performance.now()
      phase = 'main pool connection'
      await main`SELECT 1`
      test.diagnostic(`main pool connection + probe: ${Math.round(performance.now() - connected)} ms`)
      const blocked = new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`Managed load test exceeded its measurement budget at ${phase}`)), 100_000)
      })
      let waiting = 0
      let peak = 0
      phase = 'reservation / AI barrier'
      const reservationStarted = performance.now()
      jobs = Array.from({ length: 6 }, () => runTelegramReadingAttempt(main, user, randomUUID(), async () => {
        waiting += 1
        peak = Math.max(peak, waiting)
        if (waiting === 6) entered.resolve()
        await held.promise
        waiting -= 1
        return 'concurrent mock interpretation'
      }))
      const timed = async (label, action) => {
        const started = performance.now()
        try {
          const result = await Promise.race([action(), blocked])
          assert.equal(waiting, 6)
          return result
        } catch (error) {
          const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : error?.statusCode
          test.diagnostic(`${label} failed, code=${code ?? 'unknown'}`)
          throw error
        } finally {
          test.diagnostic(`${label}: ${(performance.now() - started).toFixed(1)} ms`)
        }
      }
      const services = {
        approve: (input) => runTelegramCheckoutWithBudget((signal) => withTelegramCheckoutDatabase(signal, (sql) => {
          checkoutPool = sql
          assert.equal(sql.options.max, 1)
          return approveTelegramStarsCheckout(sql, input, signal)
        })),
        answer: async (_id, ok) => assert.equal(ok, true),
        confirm: (payment) => confirmTelegramStarsPurchase(main, payment),
        refund: (payment) => finalizeStarsRefund(main, payment),
        archive: async () => assert.fail('unexpected webhook incident'),
      }
      const actor = { id: Number(payer) }
      const message = (type, { orderId, chargeId }) => ({ update_id: type === 'successful_payment' ? 2 : 3, message: {
        chat: { ...actor, type: 'private' }, from: actor,
        [type]: { invoice_payload: orderId, telegram_payment_charge_id: chargeId, total_amount: 1, currency: 'XTR' },
      } })
      await Promise.race([entered.promise, blocked, Promise.race(jobs).then(() => assert.fail('generation finished before barrier'))])
      test.diagnostic(`reservation / AI barrier: ${Math.round(performance.now() - reservationStarted)} ms`)
      phase = 'pool inspection'
      const activity = await timed('pg_stat_activity', () => db`
        SELECT state, xact_start, EXISTS (
          SELECT 1 FROM pg_locks WHERE pg_locks.pid = pg_stat_activity.pid AND locktype = 'advisory'
        ) AS advisory_lock
        FROM pg_stat_activity WHERE application_name = ${applicationName}
      `)
      assert.ok(activity.length > 0 && activity.length <= 5)
      assert.ok(activity.every(({ state, xact_start, advisory_lock }) => state === 'idle' && xact_start === null && !advisory_lock))
      phase = 'balance and ordinary write'
      assert.equal(await timed('balance read', () => getAvailableTelegramCreditBalance(main, user)), 0)
      await timed('ordinary write', () => main`UPDATE telegram_users SET last_activity_at = clock_timestamp() WHERE telegram_id = ${user}`)
      phase = 'financial operations'
      const payments = await Promise.allSettled([
        timed('pre_checkout_query', () => processTelegramWebhookUpdate({ update_id: 1, pre_checkout_query: {
          id: 'managed-load-checkout', from: actor, invoice_payload: toCheckout.orderId, currency: 'XTR', total_amount: 1,
        } }, services)),
        timed('successful_payment', () => processTelegramWebhookUpdate(message('successful_payment', toPurchase), services)),
        timed('refunded_payment', () => processTelegramWebhookUpdate(message('refunded_payment', toRefund), services)),
      ])
      const rejection = payments.find((result) => result.status === 'rejected')
      if (rejection) throw rejection.reason
      const statuses = await main`SELECT status FROM telegram_stars_orders WHERE telegram_id = ${payer} ORDER BY status`
      assert.deepEqual(statuses.map(({ status }) => status), ['checkout_approved', 'paid', 'refunded'])
      test.diagnostic(`peak waiting mock AI calls: ${peak}; idle connections: ${activity.length}; open transactions: 0`)
      passedChecks = true
    } catch (error) {
      test.diagnostic(`load failed at ${phase}`)
      throw error
    } finally {
      clearTimeout(timer)
      test.signal.removeEventListener('abort', abort)
      held.resolve()
      const cleanupStarted = performance.now()
      if (!passedChecks) await Promise.allSettled([main.end({ timeout: 5 }), checkoutPool?.end({ timeout: 5 })])
      const watchdog = setTimeout(abort, 30_000)
      let outcomes
      try {
        outcomes = await Promise.allSettled(jobs)
      } finally {
        clearTimeout(watchdog)
        await main.end({ timeout: 3 })
        await checkoutPool?.end({ timeout: 3 })
      }
      test.diagnostic(`finalization and cleanup: ${Math.round(performance.now() - cleanupStarted)} ms`)
      if (passedChecks) assert.equal(outcomes.filter(({ value }) => value?.status === 'completed').length, 6)
    }
  })
}
