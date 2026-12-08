import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createJiti } from 'jiti'
import {
  applyTelegramCredit,
  completeTelegramReading,
  confirmTelegramStarsPurchase,
  getAvailableTelegramCreditBalance,
  getCompletedTelegramReading,
  isTelegramReadingCompensated,
  refundTelegramReading,
  refundTelegramReadingInTransaction,
  TelegramCreditIdempotencyConflictError,
  TelegramReadingIdConflictError,
  withTelegramReadingLock,
} from '../server/utils/telegram-credits.ts'

export async function testReadingGenerationCompatibility(db, t) {
  const addUser = (id, balance = 0) => db`
    INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES (${id}, ${id}, ${balance})
  `
  const spend = (user, id) => applyTelegramCredit(db, user, -1, 'free_credit_spend', `spend:${user}:${id}`, id)
  const start = (user, id, owner = randomUUID()) => db`
    INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
    VALUES (${id}, ${user}, 'processing', ${owner}, clock_timestamp() + interval '150 seconds')
  `
  const rows = async (user) => [...await db`
    SELECT idempotency_key, source_id FROM telegram_credit_transactions WHERE telegram_id = ${user} ORDER BY id
  `]

  await t.test('legacy inserts and state constraints preserve the order of successful completions', async () => {
    const user = 'generation-order'
    await addUser(user)
    const early = randomUUID()
    const late = randomUUID()
    await start(user, early)
    await db`INSERT INTO telegram_readings (reading_id, telegram_id, interpretation) VALUES (${late}, ${user}, 'legacy writer')`
    await db`UPDATE telegram_readings SET generation_state = 'completed', interpretation = 'completed after legacy writer',
      generation_owner = NULL, lease_expires_at = NULL, finalized_at = clock_timestamp() WHERE reading_id = ${early}`
    const ordered = await db`SELECT reading_id FROM telegram_readings WHERE telegram_id = ${user} ORDER BY completion_order`
    assert.deepEqual(ordered.map((row) => row.reading_id), [late, early])
    assert.equal(await getCompletedTelegramReading(db, user, late.toUpperCase()), 'legacy writer')
    assert.equal(await getCompletedTelegramReading(db, user, early), 'completed after legacy writer')
    assert.deepEqual(await refundTelegramReading(db, user, early), { refunded: false, completed: true })

    const invalid = (state, owner, lease, text, end, reason) => db`
      INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at,
        interpretation, finalized_at, failure_reason)
      VALUES (${randomUUID()}, ${user}, ${state}, ${owner}, ${lease}, ${text}, ${end}, ${reason})
    `
    const now = new Date()
    for (const args of [
      ['unrecognized', null, null, null, null, null],
      [null, randomUUID(), null, null, null, null],
      ['processing', null, now, null, null, null],
      ['processing', randomUUID(), now, 'premature result', null, null],
      ['completed', randomUUID(), null, 'valid text', now, null],
      ['completed', null, now, 'valid text', now, null],
      ['completed', null, null, '\t\n', now, null],
      ['failed', null, null, null, now, null],
      ['failed', null, null, 'unexpected result', now, 'lease_expired'],
    ]) {
      await assert.rejects(invalid(...args), { code: '23514' })
    }
  })

  await t.test('mixed-case retries use legacy debits, and ambiguous aliases fail without a new debit', async () => {
    const user = 'generation-alias'
    const secondUser = 'generation-alias-rival'
    await addUser(user, 5)
    await addUser(secondUser, 5)
    const legacy = 'abcdef12-1234-4234-8234-abcdef123456'
    const upper = legacy.toUpperCase()
    await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key)
      VALUES (${user}, -1, 'free_credit_spend', ${`spend:${user}:${upper}`})`
    assert.equal((await spend(user, legacy)).applied, false)
    assert.equal((await refundTelegramReading(db, user, upper)).refunded, true)
    assert.equal(await isTelegramReadingCompensated(db, user, upper), true)
    assert.equal((await refundTelegramReading(db, user, legacy)).refunded, false)
    assert.deepEqual(await rows(user), [
      { idempotency_key: `spend:${user}:${upper}`, source_id: null },
      { idempotency_key: `refund:${user}:${legacy}`, source_id: legacy },
    ])
    await assert.rejects(spend(secondUser, legacy), TelegramReadingIdConflictError)
    await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key, source_id)
      VALUES (${secondUser}, -1, 'free_credit_spend', ${`spend:${secondUser}:${legacy}`}, ${legacy})`
    await assert.rejects(spend(user, upper), TelegramReadingIdConflictError)
    await assert.rejects(spend(secondUser, legacy), TelegramReadingIdConflictError)
    assert.equal((await rows(secondUser)).length, 1)

    const concurrent = 'abcdef12-1234-4234-8234-abcdef123457'
    const results = await Promise.all([spend(user, concurrent), spend(user, concurrent.toUpperCase())])
    assert.equal(results.filter(({ applied }) => applied).length, 1)
    assert.equal((await rows(user)).at(-1).idempotency_key, `spend:${user}:${concurrent}`)

    let lockAcquired
    let release
    const acquired = new Promise((resolve) => { lockAcquired = resolve })
    const held = new Promise((resolve) => { release = resolve })
    const first = withTelegramReadingLock(db, user, concurrent.toUpperCase(), async () => {
      lockAcquired()
      await held
    })
    await Promise.race([acquired, first])
    try {
      assert.deepEqual(await withTelegramReadingLock(db, user, concurrent, () => assert.fail('duplicate generation')),
        { acquired: false })
    } finally {
      release()
      await first
    }

    const ambiguous = 'abcdef12-1234-4234-8234-abcdef123458'
    for (const spelling of [ambiguous, ambiguous.toUpperCase()]) {
      await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key, source_id)
        VALUES (${user}, -1, 'free_credit_spend', ${`spend:${user}:${spelling}`}, ${spelling})`
    }
    const before = await rows(user)
    const balance = await getAvailableTelegramCreditBalance(db, user)
    await assert.rejects(spend(user, ambiguous), TelegramCreditIdempotencyConflictError)
    await assert.rejects(refundTelegramReading(db, user, ambiguous), TelegramCreditIdempotencyConflictError)
    assert.deepEqual(await rows(user), before)
    assert.equal(await getAvailableTelegramCreditBalance(db, user), balance)
  })

  await t.test('processing and failed attempts do not take the first successful referral reward', async () => {
    const user = 'generation-invitee'
    const inviter = 'generation-inviter'
    await addUser(user, 1)
    await addUser(inviter)
    await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${user}, ${inviter})`
    const id = randomUUID()
    await spend(user, id)
    await start(user, id)
    assert.equal(await getCompletedTelegramReading(db, user, id), undefined)
    await assert.rejects(refundTelegramReading(db, user, id), TelegramReadingIdConflictError)
    await assert.rejects(completeTelegramReading(db, user, id, 'outdated writer'), TelegramReadingIdConflictError)
    await db`INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, finalized_at, failure_reason)
      VALUES (${randomUUID()}, ${user}, 'failed', clock_timestamp(), 'legacy_interrupted')`
    const successful = randomUUID()
    assert.equal((await completeTelegramReading(db, user, successful, 'first result')).firstSuccessfulReading, true)
    assert.equal((await completeTelegramReading(db, user, successful, 'replayed result')).firstSuccessfulReading, false)
    assert.equal(await getAvailableTelegramCreditBalance(db, inviter), 1)

    // Simulate the next stage's fenced transition inside the same transaction.
    await db.begin(async (tx) => {
      await tx`SELECT 1 FROM telegram_users WHERE telegram_id = ${user} FOR UPDATE`
      await tx`UPDATE telegram_readings SET generation_state = 'failed', finalized_at = clock_timestamp(),
        generation_owner = NULL, lease_expires_at = NULL, failure_reason = 'generation_failed' WHERE reading_id = ${id}`
      assert.equal((await refundTelegramReadingInTransaction(tx, user, id)).refunded, true)
      assert.equal((await refundTelegramReadingInTransaction(tx, user, id)).refunded, false)
    })
    assert.equal(await getAvailableTelegramCreditBalance(db, inviter), 1)
    assert.equal(await getAvailableTelegramCreditBalance(db, user), 1)

    const historicalUser = 'generation-historical-invitee'
    await addUser(historicalUser)
    await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${historicalUser}, ${inviter})`
    await db`INSERT INTO telegram_readings (reading_id, telegram_id) VALUES (${randomUUID()}, ${historicalUser})`
    const replay = await completeTelegramReading(db, historicalUser, randomUUID(), 'later result')
    assert.equal(replay.firstSuccessfulReading, false)
    assert.equal(await getAvailableTelegramCreditBalance(db, inviter), 1)
  })

  await t.test('Stars treats a debit linked to a processing or failed row as open until journal evidence exists', async () => {
    const jiti = createJiti(import.meta.url, { fsCache: false })
    const { requestStarsRefund } = await jiti.import('../server/utils/telegram-stars-refunds.ts')
    const user = 'generation-stars'
    await addUser(user)
    const id = randomUUID()
    const orderId = randomUUID()
    await db`INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr,
      status, pre_checkout_query_id, expires_at)
      VALUES (${orderId}, ${user}, ${orderId}, 'medium', 1, 1, 'checkout_approved',
        ${orderId}, clock_timestamp() + interval '1 hour')`
    await confirmTelegramStarsPurchase(db, { orderId, telegramId: user, amount: 1, currency: 'XTR', chargeId: orderId })
    // Fixture with a full package and an open debit, to exercise the second eligibility check.
    await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key,
      source_id, stars_order_id)
      VALUES (${user}, -1, 'free_credit_spend', ${`spend:${user}:${id.toUpperCase()}`}, ${id.toUpperCase()}, ${orderId})`
    await start(user, id)
    const check = () => requestStarsRefund(db, orderId, 'test', false, () => assert.fail('unexpected dispatch'))
    assert.equal((await check()).status, 'ineligible')
    await db`UPDATE telegram_readings SET generation_state = 'failed', finalized_at = clock_timestamp(),
      generation_owner = NULL, lease_expires_at = NULL, failure_reason = 'lease_expired' WHERE reading_id = ${id}`
    assert.equal((await check()).status, 'ineligible')
    assert.equal(await isTelegramReadingCompensated(db, user, id), false)
    await assert.rejects(refundTelegramReading(db, user, id), TelegramReadingIdConflictError)
    await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key,
      source_id, stars_order_id)
      VALUES (${user}, 1, 'generation_refund', ${`refund:${user}:${id}`}, ${id}, ${orderId})`
    assert.equal((await check()).status, 'eligible')
  })
}
