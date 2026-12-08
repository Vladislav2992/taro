import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createJiti } from 'jiti'
import postgres from 'postgres'

export async function testTelegramReadingRecovery(db, t, databaseUrl, focused) {
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { recoverTelegramReading, recoverExpiredTelegramReadings } = await jiti.import('../server/utils/telegram-reading-recovery.ts')
  const { completeTelegramReadingAttempt } = await jiti.import('../server/utils/telegram-reading-attempts.ts')
  const { applyTelegramCredit, confirmTelegramStarsPurchase, getAvailableTelegramCreditBalance } =
    await jiti.import('../server/utils/telegram-credits.ts')
  const { finalizeStarsRefund } = await jiti.import('../server/utils/telegram-stars-refunds.ts')

  const createUser = (user, balance = 0) => db`
    INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES (${user}, ${user}, ${balance})
  `
  const balance = (user) => getAvailableTelegramCreditBalance(db, user)
  const debit = (user, id) => applyTelegramCredit(db, user, -1, 'free_credit_spend', `spend:${user}:${id}`, id)
  const batch = (options, sql = db) => recoverExpiredTelegramReadings(sql, { dryRun: false, ...options }, 120_000)
  const throughput = (options) => recoverExpiredTelegramReadings(db, { dryRun: false, ...options })
  const correctness = (...args) => focused !== 'recovery-throughput' ? t.test(...args) : undefined
  const record = async (user, seconds, id = randomUUID()) => {
    const token = randomUUID()
    await db`
      INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
      VALUES (${id}, ${user}, 'processing', ${token}, clock_timestamp() + ${seconds} * interval '1 second')
    `
    return { id, token }
  }
  const reading = async (id) => (await db`SELECT generation_state, interpretation FROM telegram_readings WHERE reading_id = ${id}`)[0]
  const park = async (user, seconds) => {
    const id = randomUUID()
    await debit(user, id)
    return record(user, seconds, id)
  }
  const purchase = async (user) => {
    const id = randomUUID()
    const evidence = { orderId: id, telegramId: user, chargeId: randomUUID(), currency: 'XTR', amount: 1 }
    await db`
      INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits,
        amount_xtr, status, pre_checkout_query_id, expires_at)
      VALUES (${id}, ${user}, ${id}, 'test', 1, 1, 'checkout_approved', ${id}, now() + interval '1 hour')
    `
    await confirmTelegramStarsPurchase(db, evidence)
    return evidence
  }

  await t.test('cold and warm connection, BEGIN, SQL and COMMIT timing probes', async (test) => {
    const pool = postgres(databaseUrl, { max: 1, prepare: false, connect_timeout: 10 })
    const measure = async (connection, name, query) => {
      const started = performance.now()
      await connection.unsafe(query)
      test.diagnostic(`${name}: ${(performance.now() - started).toFixed(1)} ms`)
    }
    try {
      for (const temperature of ['cold', 'warm']) {
        const started = performance.now()
        const connection = await pool.reserve()
        test.diagnostic(`${temperature} connection reservation: ${(performance.now() - started).toFixed(1)} ms`)
        try {
          await measure(connection, `${temperature} BEGIN`, 'BEGIN READ ONLY')
          await measure(connection, `${temperature} SQL`, 'SELECT 1')
          await measure(connection, `${temperature} COMMIT`, 'COMMIT')
          test.diagnostic(`${temperature} total probe: ${(performance.now() - started).toFixed(1)} ms`)
        } catch (error) {
          await connection.unsafe('ROLLBACK').catch(() => {})
          throw error
        } finally {
          connection.release()
        }
      }
    } finally {
      await pool.end({ timeout: 3 })
    }
  })

  await correctness('active, missing, foreign, legacy and completed reads are fenced from recovery', async () => {
    const user = 'recovery-owner'
    const other = 'recovery-other'
    await createUser(user, 4)
    await createUser(other)
    const active = await park(user, 150)
    assert.equal((await recoverTelegramReading(db, user, active.id.toUpperCase())).status, 'processing')
    assert.equal((await batch({ readingId: active.id })).eligible, 0)
    assert.equal(await balance(user), 3)
    assert.deepEqual(await recoverTelegramReading(db, other, active.id), { status: 'not_found', readingId: active.id })
    const missing = randomUUID()
    assert.deepEqual(await recoverTelegramReading(db, other, missing), { status: 'not_found', readingId: missing })
    const legacy = randomUUID()
    await debit(user, legacy)
    assert.equal((await recoverTelegramReading(db, user, legacy)).status, 'legacy_pending')
    assert.equal((await batch({ readingId: legacy })).recovered, 0)
    assert.equal(await balance(user), 2)
    const saved = randomUUID()
    await db`INSERT INTO telegram_readings (reading_id, telegram_id, interpretation) VALUES (${saved}, ${user}, 'old result')`
    assert.equal((await recoverTelegramReading(db, user, saved)).interpretation, 'old result')
    assert.equal((await recoverTelegramReading(db, other, saved)).status, 'not_found')
  })

  await correctness('dry-run, concurrent user and batch recovery, and late AI keep one financial effect', async () => {
    const user = 'recovery-concurrent'
    const inviter = 'recovery-inviter'
    await createUser(user, 2)
    await createUser(inviter)
    await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${user}, ${inviter})`
    const expired = await park(user, -10)
    const dryRun = await batch({ readingId: expired.id, dryRun: true })
    assert.equal(dryRun.scanned, 1)
    assert.equal(dryRun.eligible, 1)
    assert.equal(dryRun.recovered, 0)
    assert.ok(dryRun.oldestExpiredAgeSeconds >= 10)
    assert.equal(await balance(user), 1)
    assert.equal((await reading(expired.id)).generation_state, 'processing')
    await Promise.all([
      recoverTelegramReading(db, user, expired.id),
      batch({ readingId: expired.id }),
      batch({ readingId: expired.id }),
      completeTelegramReadingAttempt(db, user, expired.id, expired.token, 'late text'),
    ])
    assert.deepEqual(await reading(expired.id), { generation_state: 'failed', interpretation: null })
    const response = await recoverTelegramReading(db, user, expired.id)
    assert.equal(response.creditOutcome, 'credited')
    assert.equal(response.reason, 'lease_expired')
    assert.equal(response.freeReadingsBalance, 2)
    assert.equal((await batch({ readingId: expired.id })).alreadyFinalized, 1)
    assert.equal(await balance(inviter), 0)
    const [refund] = await db`SELECT count(*)::int AS count FROM telegram_credit_transactions
      WHERE idempotency_key = ${`refund:${user}:${expired.id}`}`
    assert.equal(refund.count, 1)
    const next = await park(user, 150)
    await completeTelegramReadingAttempt(db, user, next.id, next.token, 'confirmed')
    await recoverTelegramReading(db, user, next.id)
    assert.equal(await balance(inviter), 1)
  })

  await correctness('recovery distinguishes available, reserved and finally refunded Stars credits', async () => {
    for (const status of ['paid', 'refund_pending', 'refunded']) {
      const user = `recovery-stars-${status}`
      await createUser(user)
      const order = await purchase(user)
      const { id } = await park(user, -4)
      if (status === 'refund_pending') {
        await db`UPDATE telegram_stars_orders SET status = 'refund_pending' WHERE order_id = ${order.orderId}`
      }
      if (status === 'refunded') await finalizeStarsRefund(db, order)
      const response = await recoverTelegramReading(db, user, id)
      assert.equal(response.creditOutcome, { paid: 'credited', refund_pending: 'reserved', refunded: 'skipped_refunded' }[status])
      assert.equal(response.freeReadingsBalance, status === 'paid' ? 1 : 0)
      assert.equal((await recoverTelegramReading(db, user, id)).creditOutcome, response.creditOutcome)
      if (status === 'paid') {
        await finalizeStarsRefund(db, order)
        assert.equal((await recoverTelegramReading(db, user, id)).creditOutcome, 'package_refunded')
      }
    }
  })

  await correctness('batch continues past a broken row, caps its selection and confirms an ambiguous COMMIT', async (test) => {
    await db`UPDATE telegram_readings SET recovery_retry_at = clock_timestamp() + interval '2 hours'
      WHERE generation_state = 'processing' AND lease_expires_at < clock_timestamp()`
    const user = 'recovery-batch'
    await createUser(user, 2)
    const poison = await record(user, -40) // Invalid legacy-like fixture, no matching debit.
    const valid = await park(user, -30)
    const failed = await batch({ limit: 1 })
    assert.equal(failed.failed, 1)
    assert.equal(failed.hasMore, true)
    const recovered = await batch({ limit: 1 })
    test.diagnostic(`queue after poison: ${JSON.stringify(recovered)}`)
    assert.equal(recovered.recovered, 1)
    assert.equal((await batch({ readingId: poison.id })).failed, 1)
    assert.equal((await reading(valid.id)).generation_state, 'failed')

    const ambiguous = await park(user, -20)
    let lost = true
    const broken = (...args) => db(...args)
    broken.begin = async (apply) => {
      const result = await db.begin(apply)
      if (lost) {
        lost = false
        throw new Error('COMMIT acknowledgement lost')
      }
      return result
    }
    const result = await recoverTelegramReading(broken, user, ambiguous.id)
    assert.equal(result.creditOutcome, 'credited')
    assert.equal(await balance(user), 2)
    await db`
      INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
      SELECT gen_random_uuid(), ${user}, 'processing', gen_random_uuid(), clock_timestamp() - interval '5 seconds'
      FROM generate_series(1, 51)
    `
    const limit = await batch({ dryRun: true })
    assert.equal(limit.scanned, 50)
    assert.equal(limit.hasMore, true)
    await assert.rejects(batch({ limit: 51 }), RangeError)
  })

  await correctness('terminal identifiers, results and journal links are immutable', async () => {
    const user = 'release-guard-owner'
    const other = 'release-guard-other'
    await createUser(user, 2)
    await createUser(other)
    const completed = await park(user, 150)
    const failed = await park(user, -1)
    await completeTelegramReadingAttempt(db, user, completed.id, completed.token, 'immutable result')
    await recoverTelegramReading(db, user, failed.id)
    for (const { id } of [completed, failed]) {
      await assert.rejects(db`UPDATE telegram_readings SET telegram_id = ${other} WHERE reading_id = ${id}`, { code: '23514' })
      await assert.rejects(db`UPDATE telegram_readings SET reading_id = ${randomUUID()} WHERE reading_id = ${id}`, { code: '23514' })
      await assert.rejects(db`DELETE FROM telegram_readings WHERE reading_id = ${id}`, { code: '23514' })
      await assert.rejects(db`UPDATE telegram_credit_transactions SET source_id = ${randomUUID()}
        WHERE source_id = ${id}`, { code: '23514' })
      await assert.rejects(db`DELETE FROM telegram_credit_transactions WHERE source_id = ${id}`, { code: '23514' })
    }
    await assert.rejects(db`UPDATE telegram_readings SET interpretation = 'other result'
      WHERE reading_id = ${completed.id}`, { code: '23514' })
    assert.equal(await balance(user), 1)
  })

  await correctness('a delayed user lock cannot authorize a success after lease expiry', async () => {
    const user = 'release-delayed-finalization'
    await createUser(user, 1)
    const attempt = await park(user, 0.35)
    let started
    const locked = new Promise((resolve) => { started = resolve })
    const locker = db.begin(async (tx) => {
      await tx`SELECT telegram_id FROM telegram_users WHERE telegram_id = ${user} FOR UPDATE`
      started()
      await tx`SELECT pg_sleep(0.55)`
    })
    await Promise.race([locked, locker])
    const startedAt = performance.now()
    const outcome = await completeTelegramReadingAttempt(db, user, attempt.id, attempt.token, 'late text')
    await locker
    t.diagnostic(`delayed finalization ${Math.round(performance.now() - startedAt)} ms: ${outcome.status}`)
    assert.equal(outcome.status, 'processing')
    assert.equal((await recoverTelegramReading(db, user, attempt.id)).reason, 'lease_expired')
  })

  if (focused === 'recovery-correctness') return
  await t.test('scheduled recovery throughput at production budgets', async (test) => {
    // Exclude the deliberately invalid fixtures in the full suite from this benchmark.
    await db`UPDATE telegram_readings SET recovery_retry_at = clock_timestamp() + interval '2 hours'
      WHERE generation_state = 'processing' AND lease_expires_at < clock_timestamp()`
    for (const count of [1, 10, 50, 63]) {
      const user = `release-queue-${count}`
      await createUser(user)
      await db.begin(async (tx) => {
        const ids = await tx`
          INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
          SELECT gen_random_uuid(), ${user}, 'processing', gen_random_uuid(), clock_timestamp() - interval '10 seconds'
          FROM generate_series(1, ${count}::int) RETURNING reading_id
        `
        await tx`
          INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key, source_id)
          SELECT ${user}, -1, 'free_credit_spend', ${`spend:${user}:`} || value, value
          FROM unnest(${ids.map(({ reading_id }) => reading_id)}::text[]) AS value
        `
      })
      const start = performance.now()
      let recovered = 0
      for (let round = 1; recovered < count && round <= 5; round++) {
        const started = performance.now()
        const report = await throughput({})
        test.diagnostic(`queue ${count}, batch ${round}: ${JSON.stringify(report)}, elapsedMs=${Math.round(performance.now() - started)}`)
        assert.equal(report.failed, 0, 'Production recovery encountered an error')
        assert.ok(report.eligible <= 50)
        recovered += report.recovered
        if (recovered < count) assert.equal(report.hasMore, true)
      }
      assert.equal(recovered, count, 'Production budgets could not drain this queue in five batches')
      assert.equal(await balance(user), count)
      test.diagnostic(`queue ${count}: total ${recovered} in ${Math.round(performance.now() - start)} ms`)
    }
  })
}
