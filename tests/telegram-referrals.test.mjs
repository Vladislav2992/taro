import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import postgres from 'postgres'
import {
  applyTelegramCredit,
  applyTelegramCreditInTransaction,
  confirmTelegramStarsPurchase,
  completeTelegramReading,
  completeTelegramReadingInTransaction,
  getAvailableTelegramCreditBalance,
  getCompletedTelegramReading,
  hasTelegramCreditOperation,
  isTelegramReadingCompensated,
  isTelegramReadingIdOwnedByAnotherUser,
  refundTelegramReading,
  refundTelegramReadingInTransaction,
  TelegramCreditBalanceError,
  TelegramReadingIdConflictError,
  TelegramReadingRefundedError,
  TelegramStarsPaymentConflictError,
  TelegramUserNotFoundError,
  withTelegramReadingLock,
} from '../server/utils/telegram-credits.ts'
import {
  getConfirmedTelegramReadingState,
  getOrCreateTelegramReadingId,
  requestTelegramReadingWithRecovery,
  runWithTelegramStateRefreshOnError,
} from '../app/utils/telegram-reading-recovery.ts'

const testDatabaseUrl = process.env.TEST_DATABASE_URL
const retentionOnly = process.env.TARO_TEST_BOT_RETENTION === '1'
const webhookOnly = process.env.TARO_TEST_WEBHOOK_ONLY === '1'
const refundsOnly = process.env.TARO_TEST_REFUNDS_ONLY === '1'
const checkoutLatencyOnly = webhookOnly && process.env.TARO_TEST_CHECKOUT_LATENCY === '1'
const focused = process.env.TARO_TEST_READING_SCENARIO
assert.ok(!focused || ['fencing', 'commit', 'financial', 'load', 'recovery-correctness', 'recovery-throughput'].includes(focused),
  'Unknown focused reading scenario')

function databaseIdentity(connectionString) {
  const url = new URL(connectionString)
  const hostname = url.hostname.toLowerCase().replace(/-pooler(?=\.|$)/g, '')
  return `${hostname}/${decodeURIComponent(url.pathname.slice(1))}`
}

function parseDatabaseAllowlist(value) {
  if (!value?.trim()) {
    throw new Error('Set TEST_DATABASE_ALLOWLIST explicitly; use comma-separated canonical host/database identities.')
  }

  const identities = value.split(',').map((entry) => entry.trim()).filter(Boolean).map((entry) => {
    const separator = entry.indexOf('/')
    const hostname = entry.slice(0, separator).toLowerCase().replace(/-pooler(?=\.|$)/g, '')
    const database = entry.slice(separator + 1)
    if (separator <= 0 || !database || database.includes('/')) {
      throw new Error('TEST_DATABASE_ALLOWLIST entries must use host/database format.')
    }
    return `${hostname}/${decodeURIComponent(database)}`
  })

  return new Set(identities)
}

test(retentionOnly ? 'Telegram bot retention on an isolated PostgreSQL schema'
  : refundsOnly ? 'Telegram Stars refunds on an isolated PostgreSQL schema' : checkoutLatencyOnly ? 'Telegram checkout latency on an isolated test schema'
  : 'Telegram credits, referrals and Stars purchases are atomic and idempotent in PostgreSQL', async (t) => {
  if (!testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL must be provided explicitly; the test does not load .env.')
  }

  const parsedUrl = new URL(testDatabaseUrl)
  const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1))
  assert.doesNotMatch(databaseName, /prod/i, 'Refusing to run against a production-named database')
  const testIdentity = databaseIdentity(testDatabaseUrl)
  const allowedIdentities = parseDatabaseAllowlist(process.env.TEST_DATABASE_ALLOWLIST)
  assert.ok(allowedIdentities.has(testIdentity), 'TEST_DATABASE_URL does not match TEST_DATABASE_ALLOWLIST; refusing to run SQL')

  for (const variable of ['NUXT_DATABASE_URL', 'DATABASE_URL', 'DATABASE_URL_POOLED']) {
    const applicationDatabaseUrl = process.env[variable]
    if (applicationDatabaseUrl) {
      assert.notEqual(
        testIdentity,
        databaseIdentity(applicationDatabaseUrl),
        `Refusing to run tests against the database configured by ${variable}`,
      )
    }
  }

  const admin = postgres(testDatabaseUrl, { max: 1, prepare: false, connect_timeout: 10 })
  const schema = `telegram_referral_test_${randomUUID().replaceAll('-', '')}`

  const trace = Boolean(focused && process.env.TARO_TEST_TRACE_PHASES === '1')
  const pool = postgres(testDatabaseUrl, { max: 8, prepare: false, connect_timeout: 10,
    debug: trace ? (connection, query) => {
      const marker = /^(begin|commit|rollback)\b/i.exec(query.trim())?.[1]?.toUpperCase()
      if (marker) t.diagnostic(`driver ${marker} dispatched on connection ${connection} at ${Math.round(performance.now())}ms`)
    } : false })
  const db = (strings, ...values) => pool.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
    return tx(strings, ...values)
  })
  db.begin = async (run) => {
    const start = performance.now()
    let phase = 'acquire+BEGIN'
    let afterWork = start
    try {
      return await pool.begin(async (tx) => {
        if (trace) t.diagnostic(`transaction acquire+BEGIN: ${Math.round(performance.now() - start)}ms`)
        phase = 'SQL'
        try {
          await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
          const result = await run(tx)
          phase = 'COMMIT'
          return result
        } catch (error) {
          phase = 'ROLLBACK'
          throw error
        } finally {
          afterWork = performance.now()
        }
      })
    } finally {
      if (trace) t.diagnostic(`transaction ${phase}: ${Math.round(performance.now() - afterWork)}ms; total ${Math.round(performance.now() - start)}ms`)
    }
  }
  const withSchemaConnection = async (run) => {
    return run(db)
  }
  const cleanupSchema = async () => {
    const cleanup = postgres(testDatabaseUrl, { max: 1, prepare: false, connect_timeout: 10 })
    try {
      await cleanup.begin(async (tx) => {
        await tx`SET LOCAL lock_timeout = '2s'`
        await tx`SET LOCAL statement_timeout = '10s'`
        await tx.unsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`)
      })
    } catch (error) {
      const code = typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : 'unknown'
      throw new Error(`Could not clean up this run's isolated schema ${schema} (code ${code})`)
    } finally {
      await cleanup.end({ timeout: 5 })
    }
  }
  const applySqlFile = async (path) => {
    const sql = await readFile(new URL(`../server/database/${path}`, import.meta.url), 'utf8')
    await db.begin((tx) => tx.unsafe(sql.replace(/^BEGIN;\s*/, '').replace(/\s*COMMIT;\s*$/, '')).simple())
  }
  const applyGenerationMigration = () => applySqlFile('migrations/20261207_telegram_reading_generation.sql')
  const testWebhook = () => t.test('Telegram webhook persists checkout decisions and financial outcomes', async (subtest) => {
    const { testStarsWebhookPersistence } = await import('./telegram-webhook.scenarios.mjs')
    await testStarsWebhookPersistence(db, testDatabaseUrl, schema, subtest, async () => {
      // The load scenario uses separate pools. Retire the now-idle fixture connections.
      await pool.end({ timeout: 5 })
    })
  })

  try {
    try {
      await admin.unsafe(`CREATE SCHEMA "${schema}"`)
    } finally {
      await admin.end({ timeout: 5 })
    }
    if (retentionOnly) {
      await applySqlFile('telegram-users.sql')
      await applySqlFile('migrations/20261009_telegram_referrals_credits.sql')
      await applySqlFile('migrations/20261212_telegram_bot_retention.sql')
      await applySqlFile('migrations/20261212_telegram_bot_retention.sql')
      await applySqlFile('migrations/20261223_locale.sql')
      await applySqlFile('migrations/20261224_reading_debit_locale.sql')
      await applySqlFile('migrations/20261223_locale.sql')
      await applySqlFile('migrations/20261224_reading_debit_locale.sql')
      const { testBotRetention } = await import('./telegram-bot-retention.scenarios.mjs')
      const retentionDb = postgres(testDatabaseUrl, {
        max: 4, prepare: false, connect_timeout: 10, connection: { search_path: schema },
      })
      try {
        await testBotRetention(retentionDb, t)
      } finally {
        await retentionDb.end({ timeout: 5 })
      }
      return
    }
    if (focused || webhookOnly || refundsOnly) {
      for (const path of ['telegram-users.sql', 'migrations/20261009_telegram_referrals_credits.sql',
        'migrations/20261202_telegram_stars_credits.sql', 'migrations/20261202_telegram_stars_webhook_incidents.sql']) {
        await applySqlFile(path)
      }
      await applySqlFile('migrations/20261212_telegram_bot_retention.sql')
      await applySqlFile('migrations/20261223_locale.sql')
      await applySqlFile('migrations/20261224_reading_debit_locale.sql')
      if (focused) {
        await applySqlFile('migrations/20261205_telegram_stars_refunds.sql')
        await applyGenerationMigration()
        await applySqlFile('migrations/20261207_telegram_reading_terminal_guard.sql')
        await applySqlFile('migrations/20261207_telegram_reading_transition_and_recovery.sql')
        if (focused.startsWith('recovery-')) {
          const { testTelegramReadingRecovery } = await import('./telegram-reading-recovery.scenarios.mjs')
          await testTelegramReadingRecovery(db, t, testDatabaseUrl, focused)
        } else {
          const { testManagedTelegramReadings } = await import('./telegram-reading-managed.scenarios.mjs')
          await testManagedTelegramReadings(db, testDatabaseUrl, schema, t, focused)
        }
      } else if (refundsOnly) {
        const apply = () => applySqlFile('migrations/20261205_telegram_stars_refunds.sql')
        await apply()
        await apply()
        await t.test('generation migration applies to an empty schema with all previous migrations', async () => {
          await applyGenerationMigration()
          await applyGenerationMigration()
          for (let pass = 0; pass < 2; pass++) {
            await applySqlFile('migrations/20261207_telegram_reading_terminal_guard.sql')
            await applySqlFile('migrations/20261207_telegram_reading_transition_and_recovery.sql')
          }
          assert.equal((await db`SELECT 1 FROM telegram_readings`).length, 0)
        })
        const { testStarsRefundPersistence } = await import('./telegram-stars-refunds.scenarios.mjs')
        await testStarsRefundPersistence(db, t)
      } else {
        await applyGenerationMigration()
        if (checkoutLatencyOnly) {
          const { measureTelegramCheckoutLatency } = await import('./telegram-checkout-latency.scenarios.mjs')
          await measureTelegramCheckoutLatency(db, testDatabaseUrl, schema, t, () => pool.end({ timeout: 5 }))
        } else {
          await testWebhook()
        }
      }
      return
    }
    const migrationPath = fileURLToPath(new URL('../server/database/migrations/20261009_telegram_referrals_credits.sql', import.meta.url))
    const migration = await readFile(migrationPath, 'utf8')
    const statements = migration.split(/;\s*(?:\r?\n|$)/).map((statement) => statement.trim()).filter(Boolean)
    const balancesAfterMigration = await withSchemaConnection(async (db) => {
      await db`CREATE TABLE telegram_users (
        telegram_id TEXT PRIMARY KEY,
        free_readings_balance INTEGER NOT NULL DEFAULT 1 CHECK (free_readings_balance >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`
      await db`INSERT INTO telegram_users (telegram_id, free_readings_balance) VALUES
        ('inviter', 7), ('referred-a', 0), ('referred-b', 3), ('reader', 5)`

      const applyMigration = () => db.begin(async (tx) => {
        for (const statement of statements.slice(1, -1)) await tx.unsafe(statement)
      })
      await applyMigration()
      await applyMigration()
      await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES
        ('referred-a', 'inviter'), ('referred-b', 'inviter')`
      const legacyReading = '00000000-0000-4000-8000-000000000001'
      await db`UPDATE telegram_users SET free_readings_balance = 4 WHERE telegram_id = 'reader'`
      await db`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key)
        VALUES ('reader', -1, 'free_credit_spend', ${`spend:reader:${legacyReading}`})`
      const savedReading = randomUUID()
      const historicalWithoutText = randomUUID()
      await db`INSERT INTO telegram_readings (reading_id, telegram_id, interpretation)
        VALUES (${savedReading}, 'reader', 'pre-migration result'), (${historicalWithoutText}, 'reader', NULL)`
      const readLegacyRows = async () => {
        const [row] = await db`
          SELECT
            (SELECT jsonb_agg(to_jsonb(u) ORDER BY telegram_id) FROM telegram_users u) AS users,
            (SELECT jsonb_agg(to_jsonb(r) ORDER BY referred_user_id) FROM telegram_referrals r) AS referrals,
            (SELECT jsonb_agg(to_jsonb(r) - ARRAY['generation_state', 'generation_owner', 'lease_expires_at',
              'finalized_at', 'failure_reason'] ORDER BY reading_id) FROM telegram_readings r) AS readings,
            (SELECT jsonb_agg(to_jsonb(c) - 'stars_order_id' - 'compensation_skipped_at' ORDER BY id)
              FROM telegram_credit_transactions c) AS credits
        `
        return row
      }
      await applySqlFile('migrations/20261212_telegram_bot_retention.sql')
      await applySqlFile('migrations/20261223_locale.sql')
      await applySqlFile('migrations/20261224_reading_debit_locale.sql')
      const beforeStars = await readLegacyRows()
      assert.ok(beforeStars.users.every(user => user.locale === 'ru'))
      assert.ok(beforeStars.readings.every(row => row.locale === 'ru'))
      const starsMigration = await readFile(new URL('../server/database/migrations/20261202_telegram_stars_credits.sql', import.meta.url), 'utf8')
      const starsStatements = starsMigration.replace(/^BEGIN;\s*/, '').replace(/\s*COMMIT;\s*$/, '')
      await db.begin((tx) => tx.unsafe(starsStatements).simple())
      assert.deepEqual(await readLegacyRows(), beforeStars)
      await db.begin((tx) => tx.unsafe(starsStatements).simple())
      assert.deepEqual(await readLegacyRows(), beforeStars)
      await applySqlFile('migrations/20261202_telegram_stars_webhook_incidents.sql')
      await applySqlFile('migrations/20261205_telegram_stars_refunds.sql')
      const diagnostics = await readFile(new URL('../server/database/diagnostics/telegram-reading-history.sql', import.meta.url), 'utf8')
      const [historical, operations] = await db.begin(async (tx) => {
        await tx`SET TRANSACTION READ ONLY`
        return tx.unsafe(diagnostics.replace(/^BEGIN TRANSACTION READ ONLY;\s*/, '').replace(/\s*COMMIT;\s*$/, '')).simple()
      })
      assert.equal(historical[0].reading_id, historicalWithoutText)
      assert.equal(operations[0].evidence, 'debit_without_closure_evidence')
      await applyGenerationMigration()
      assert.deepEqual(await readLegacyRows(), beforeStars)
      await applyGenerationMigration()
      assert.deepEqual(await readLegacyRows(), beforeStars)
      assert.deepEqual(await refundTelegramReading(db, 'reader', historicalWithoutText), { refunded: false, completed: true })
      assert.equal(await getCompletedTelegramReading(db, 'reader', historicalWithoutText), undefined)
      assert.equal(await getAvailableTelegramCreditBalance(db, 'reader'), 4)
      assert.equal(await getCompletedTelegramReading(db, 'reader', savedReading), 'pre-migration result')
      assert.equal((await applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${legacyReading}`, legacyReading)).applied, false)
      assert.equal((await refundTelegramReading(db, 'reader', legacyReading)).refunded, true)
      assert.equal(await isTelegramReadingCompensated(db, 'reader', legacyReading), true)
      return db`SELECT telegram_id, free_readings_balance FROM telegram_users ORDER BY telegram_id`
    })
    assert.deepEqual(balancesAfterMigration.map(({ telegram_id, free_readings_balance }) => [telegram_id, free_readings_balance]), [
      ['inviter', 7], ['reader', 5], ['referred-a', 0], ['referred-b', 3],
    ])
    const [initialCredits] = await withSchemaConnection((db) => db`SELECT COUNT(*)::int AS count FROM telegram_credit_transactions WHERE operation_type = 'initial_free_credit'`)
    assert.equal(initialCredits.count, 0, 'Migration must not reissue initial credits')

    await assert.rejects(
      withSchemaConnection((db) => applyTelegramCredit(db, 'missing-user', -1, 'free_credit_spend', `spend:missing-user:${randomUUID()}`)),
      TelegramUserNotFoundError,
    )
    await assert.rejects(
      withSchemaConnection((db) => applyTelegramCredit(db, 'referred-a', -1, 'free_credit_spend', `spend:referred-a:${randomUUID()}`)),
      TelegramCreditBalanceError,
    )

    const spendId = randomUUID()
    const spendKey = `spend:reader:${spendId}`
    const spendResults = await Promise.all([
      withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', spendKey, spendId)),
      withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', spendKey, spendId)),
    ])
    assert.equal(spendResults.filter(({ applied }) => applied).length, 1)
    assert.equal(spendResults.filter(({ applied }) => !applied).length, 1)
    const [readerAfterSpend] = await withSchemaConnection((db) => db`SELECT free_readings_balance FROM telegram_users WHERE telegram_id = 'reader'`)
    assert.equal(readerAfterSpend.free_readings_balance, 4)

    const refundId = randomUUID()
    await withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${refundId}`, refundId))
    const refunds = await Promise.all([
      withSchemaConnection((db) => refundTelegramReading(db, 'reader', refundId)),
      withSchemaConnection((db) => refundTelegramReading(db, 'reader', refundId)),
    ])
    assert.equal(refunds.filter(({ refunded }) => refunded).length, 1)
    const [readerAfterRefund] = await withSchemaConnection((db) => db`SELECT free_readings_balance FROM telegram_users WHERE telegram_id = 'reader'`)
    assert.equal(readerAfterRefund.free_readings_balance, 4)
    const [refundCount] = await withSchemaConnection((db) => db`SELECT COUNT(*)::int AS count FROM telegram_credit_transactions WHERE idempotency_key = ${`refund:reader:${refundId}`}`)
    assert.equal(refundCount.count, 1)
    await assert.rejects(
      withSchemaConnection((db) => completeTelegramReading(db, 'reader', refundId, 'must not complete a refunded attempt')),
      TelegramReadingRefundedError,
    )

    const crashedAttemptId = randomUUID()
    await withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${crashedAttemptId}`, crashedAttemptId))
    const retryAfterCrash = await withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${crashedAttemptId}`, crashedAttemptId))
    assert.equal(retryAfterCrash.applied, false, 'A retry after a crash must reuse the original debit')
    await withSchemaConnection((db) => completeTelegramReading(db, 'reader', crashedAttemptId, 'saved result'))
    assert.equal(await withSchemaConnection((db) => getCompletedTelegramReading(db, 'reader', crashedAttemptId)), 'saved result')
    assert.deepEqual(await withSchemaConnection((db) => refundTelegramReading(db, 'reader', crashedAttemptId)), { refunded: false, completed: true })

    const sameId = randomUUID()
    const sameIdResults = await Promise.all([
      withSchemaConnection((db) => completeTelegramReading(db, 'referred-a', sameId, 'result')),
      withSchemaConnection((db) => completeTelegramReading(db, 'referred-a', sameId, 'duplicate')),
    ])
    const savedSameIdResult = await withSchemaConnection((db) => getCompletedTelegramReading(db, 'referred-a', sameId))
    assert.ok(['result', 'duplicate'].includes(savedSameIdResult))
    assert.equal(sameIdResults.filter(({ firstSuccessfulReading }) => firstSuccessfulReading).length, 1)
    await assert.rejects(
      withSchemaConnection((db) => completeTelegramReading(db, 'referred-b', sameId, 'cross-user result')),
      TelegramReadingIdConflictError,
    )
    const distinctIds = [randomUUID(), randomUUID()]
    const distinctLockResults = await Promise.all(distinctIds.map((id) => withSchemaConnection((db) => withTelegramReadingLock(db, 'referred-b', id, async (tx) => {
      await completeTelegramReadingInTransaction(tx, 'referred-b', id, `result-${id}`)
      return { status: 'completed' }
    }))))
    assert.equal(distinctLockResults.every(({ acquired }) => acquired), true, 'Different reading IDs must not block each other')

    const sharedAttemptId = randomUUID()
    const sharedSpendResults = await Promise.all([
      withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${sharedAttemptId}`, sharedAttemptId)),
      withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${sharedAttemptId}`, sharedAttemptId)),
    ])
    assert.equal(sharedSpendResults.filter(({ applied }) => applied).length, 1)
    const [sharedSpendCount] = await withSchemaConnection((db) => db`SELECT COUNT(*)::int AS count FROM telegram_credit_transactions WHERE idempotency_key = ${`spend:reader:${sharedAttemptId}`}`)
    assert.equal(sharedSpendCount.count, 1)
    let releaseSharedGeneration
    let notifySharedGenerationStarted
    const sharedGenerationStarted = new Promise((resolve) => { notifySharedGenerationStarted = resolve })
    const sharedGenerationRelease = new Promise((resolve) => { releaseSharedGeneration = resolve })
    let sharedGeneratorCalls = 0
    const firstSharedRequest = withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', sharedAttemptId, async (tx) => {
      sharedGeneratorCalls += 1
      notifySharedGenerationStarted()
      await sharedGenerationRelease
      await completeTelegramReadingInTransaction(tx, 'reader', sharedAttemptId, 'shared result')
      return { status: 'completed', interpretation: 'shared result' }
    }))
    await sharedGenerationStarted
    const duplicateSharedRequest = await withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', sharedAttemptId, async () => {
      sharedGeneratorCalls += 1
      return { status: 'completed', interpretation: 'duplicate result' }
    }))
    assert.deepEqual(duplicateSharedRequest, { acquired: false })
    assert.equal(sharedGeneratorCalls, 1, 'A duplicate reading ID must not start a second generator')
    releaseSharedGeneration()
    const sharedRequestResult = await firstSharedRequest
    assert.deepEqual(sharedRequestResult, { acquired: true, value: { status: 'completed', interpretation: 'shared result' } })
    const sharedRetry = await withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', sharedAttemptId, async (tx) => {
      const saved = await getCompletedTelegramReading(tx, 'reader', sharedAttemptId)
      if (saved) return { status: 'completed', interpretation: saved }
      sharedGeneratorCalls += 1
      return { status: 'completed', interpretation: 'unexpected generation' }
    }))
    assert.equal(sharedRetry.value.interpretation, 'shared result')
    assert.equal(sharedGeneratorCalls, 1, 'A retry after saving must return the same result without generating again')

    const refundRaceId = randomUUID()
    await withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${refundRaceId}`, refundRaceId))
    let releaseFailedGeneration
    let notifyFailedGenerationStarted
    const failedGenerationStarted = new Promise((resolve) => { notifyFailedGenerationStarted = resolve })
    const failedGenerationRelease = new Promise((resolve) => { releaseFailedGeneration = resolve })
    let retryGenerationCalls = 0
    const failedRequest = withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', refundRaceId, async (tx) => {
      notifyFailedGenerationStarted()
      await failedGenerationRelease
      const refund = await refundTelegramReadingInTransaction(tx, 'reader', refundRaceId)
      return { status: refund.refunded ? 'refunded' : 'not-refunded' }
    }))
    await failedGenerationStarted
    const concurrentCompletion = await withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', refundRaceId, async () => {
      retryGenerationCalls += 1
      return { status: 'completed' }
    }))
    assert.deepEqual(concurrentCompletion, { acquired: false }, 'A competing request must not race refund against completion')
    assert.equal(retryGenerationCalls, 0)
    releaseFailedGeneration()
    assert.deepEqual(await failedRequest, { acquired: true, value: { status: 'refunded' } })
    const refundedRetry = await withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', refundRaceId, async (tx) => {
      if (await hasTelegramCreditOperation(tx, `refund:reader:${refundRaceId}`)) return { status: 'refunded' }
      retryGenerationCalls += 1
      return { status: 'completed' }
    }))
    assert.deepEqual(refundedRetry.value, { status: 'refunded' })
    assert.equal(retryGenerationCalls, 0, 'A confirmed refund must prevent further generation for that attempt')

    const processCrashId = randomUUID()
    await withSchemaConnection((db) => applyTelegramCredit(db, 'reader', -1, 'free_credit_spend', `spend:reader:${processCrashId}`, processCrashId))
    await assert.rejects(
      withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', processCrashId, async () => {
        throw new Error('simulated process failure')
      })),
      /simulated process failure/,
    )
    const recoveredAfterCrash = await withSchemaConnection((db) => withTelegramReadingLock(db, 'reader', processCrashId, async (tx) => {
      const debitExists = await hasTelegramCreditOperation(tx, `spend:reader:${processCrashId}`)
      assert.equal(debitExists, true)
      await completeTelegramReadingInTransaction(tx, 'reader', processCrashId, 'recovered result')
      return { status: 'completed' }
    }))
    assert.deepEqual(recoveredAfterCrash.value, { status: 'completed' })
    const [crashSpendCount] = await withSchemaConnection((db) => db`SELECT COUNT(*)::int AS count FROM telegram_credit_transactions WHERE idempotency_key = ${`spend:reader:${processCrashId}`}`)
    assert.equal(crashSpendCount.count, 1, 'Recovery after process failure must not create a second debit')

    const [inviterAfterRewards] = await withSchemaConnection((db) => db`SELECT free_readings_balance FROM telegram_users WHERE telegram_id = 'inviter'`)
    assert.equal(inviterAfterRewards.free_readings_balance, 9)
    const [rewardCount] = await withSchemaConnection((db) => db`SELECT COUNT(*)::int AS count FROM telegram_credit_transactions WHERE telegram_id = 'inviter' AND operation_type = 'referral_reward'`)
    assert.equal(rewardCount.count, 2)
    assert.equal(await withSchemaConnection((db) => isTelegramReadingIdOwnedByAnotherUser(db, 'referred-a', sameId)), false)
    assert.equal(await withSchemaConnection((db) => isTelegramReadingIdOwnedByAnotherUser(db, 'referred-b', sameId)), true)
    await t.test('Stars purchases, FIFO spending, and generation compensation', () => testStarsCredits(db))
    await t.test('Concurrent top-up, referral reward, and spending preserve the wallet', () => testConcurrentCredits(db))
    await applySqlFile('migrations/20261207_telegram_reading_terminal_guard.sql')
    await applySqlFile('migrations/20261207_telegram_reading_terminal_guard.sql')
    const rolloutSnapshot = async () => {
      const sql = await readFile(new URL('../server/database/diagnostics/telegram-reading-rollout-snapshot.sql', import.meta.url), 'utf8')
      return db.begin(async (tx) => {
        await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
        return tx.unsafe(sql.replace(/^BEGIN[^;]*;\s*/, '').replace(/\s*COMMIT;\s*$/, '')).simple()
      })
    }
    const beforeReleaseGuard = await rolloutSnapshot()
    await applySqlFile('migrations/20261207_telegram_reading_transition_and_recovery.sql')
    await applySqlFile('migrations/20261207_telegram_reading_transition_and_recovery.sql')
    assert.deepEqual(await rolloutSnapshot(), beforeReleaseGuard)
    const postflight = await readFile(new URL('../server/database/diagnostics/telegram-reading-rollout-post.sql', import.meta.url), 'utf8')
    const postflightResults = await db.begin(async (tx) => {
      await tx`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`
      return tx.unsafe(postflight.replace(/^BEGIN[^;]*;\s*/, '').replace(/\s*COMMIT;\s*$/, '')).simple()
    })
    const [columns, triggers, constraints, indexes, , anomalies] = postflightResults.filter((result) => result.command === 'SELECT')
    assert.equal(columns.length, 7)
    assert.equal(triggers.length, 3)
    assert.equal(constraints[0].convalidated, true)
    assert.equal(indexes.length, 3)
    assert.equal(anomalies.length, 0)
    // State-shape tests intentionally construct anomalous records. Introduce them after the rollout baseline check.
    const { testReadingGenerationCompatibility } = await import('./telegram-reading-generation.scenarios.mjs')
    await testReadingGenerationCompatibility(db, t)
    const { testManagedTelegramReadings } = await import('./telegram-reading-managed.scenarios.mjs')
    await testManagedTelegramReadings(db, testDatabaseUrl, schema, t)
    const { testTelegramReadingRecovery } = await import('./telegram-reading-recovery.scenarios.mjs')
    await testTelegramReadingRecovery(db, t, testDatabaseUrl)
    await t.test('Stars orders and invoice links are recoverable without crediting purchases', async () => {
      const { testStarsOrderPersistence } = await import('./telegram-stars-orders.scenarios.mjs')
      await testStarsOrderPersistence(db)
    })
    await testWebhook()
  } finally {
    await pool.end({ timeout: 5 })
    await cleanupSchema()
  }
})

async function testStarsCredits(db) {
  await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES
    ('buyer', 'buyer-code', 1), ('other-buyer', 'other-buyer-code', 0)`
  await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES ('buyer', 'inviter')`

  const first = '10000000-0000-4000-8000-000000000001'
  const second = '10000000-0000-4000-8000-000000000002'
  const addOrder = (orderId, telegramId, credits) => db`
    INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr, expires_at)
    VALUES (${orderId}, ${telegramId}, ${orderId}, 'test-package', ${credits}, 1, NOW() + interval '1 hour')
  `
  const approve = (orderId) => db`
    UPDATE telegram_stars_orders SET status = 'checkout_approved', pre_checkout_query_id = ${`query:${orderId}`}
    WHERE order_id = ${orderId}
  `
  const order = async (orderId) => (await db`
    SELECT status, remaining_credits, telegram_payment_charge_id FROM telegram_stars_orders WHERE order_id = ${orderId}
  `)[0]
  const balance = (user = 'buyer') => getAvailableTelegramCreditBalance(db, user)
  const spend = (readingId) => applyTelegramCredit(db, 'buyer', -1, 'free_credit_spend', `spend:buyer:${readingId}`, readingId)
  const compensate = (readingId) => refundTelegramReading(db, 'buyer', readingId)
  const payment = { orderId: first, telegramId: 'buyer', amount: 1, currency: 'XTR', chargeId: 'charge-1' }
  const confirm = (overrides = {}) => confirmTelegramStarsPurchase(db, { ...payment, ...overrides })

  await addOrder(first, 'buyer', 3)
  await addOrder(second, 'buyer', 2)
  await assert.rejects(db`UPDATE telegram_stars_orders SET credits = 9 WHERE order_id = ${first}`, { code: '23514' })
  await assert.rejects(db`UPDATE telegram_stars_orders SET amount_xtr = 2 WHERE order_id = ${first}`, { code: '23514' })
  await assert.rejects(db`UPDATE telegram_stars_orders SET status = 'unknown' WHERE order_id = ${first}`, { code: '23514' })
  await assert.rejects(db`
    INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr, expires_at)
    VALUES (${randomUUID()}, 'buyer', ${first}, 'test-package', 1, 1, NOW() + interval '1 hour')
  `, { code: '23505' })
  await assert.rejects(db`
    INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key, source_id, stars_order_id)
    VALUES ('other-buyer', -1, 'free_credit_spend', 'cross-owner-credit', ${first}, ${first})
  `, { code: '23503' })
  await assert.rejects(db`UPDATE telegram_stars_orders SET remaining_credits = 1 WHERE order_id = ${first}`, { code: '23514' })
  assert.equal(await balance(), 1)
  await assert.rejects(confirm(), TelegramStarsPaymentConflictError)
  await approve(first)
  await assert.rejects(db`
    UPDATE telegram_stars_orders SET status = 'checkout_approved', pre_checkout_query_id = ${`query:${first}`}
    WHERE order_id = ${second}
  `, { code: '23505' })
  await approve(second)
  for (const overrides of [{ telegramId: 'other-buyer' }, { amount: 2 }, { currency: 'USD' }, { orderId: randomUUID() }]) {
    await assert.rejects(confirm(overrides), TelegramStarsPaymentConflictError)
  }
  assert.equal(await balance(), 1)

  const confirmations = await Promise.all([confirm(), confirm()])
  assert.equal(confirmations.filter(({ applied }) => applied).length, 1)
  assert.equal(await balance(), 4)
  assert.equal((await order(first)).remaining_credits, 3)
  assert.equal((await confirm()).applied, false)
  await assertWallet(db, 'buyer', { total: 4, purchased: 3, reserved: 0 })
  await assert.rejects(confirm({ chargeId: 'different-charge-for-first' }), TelegramStarsPaymentConflictError)

  // The already-used charge fails after the second user's credit and journal writes, rolling them back.
  const otherOrder = randomUUID()
  await addOrder(otherOrder, 'other-buyer', 2)
  await approve(otherOrder)
  await assert.rejects(confirm({ orderId: otherOrder, telegramId: 'other-buyer' }), TelegramStarsPaymentConflictError)
  assert.equal(await balance('other-buyer'), 0)
  assert.deepEqual(await order(otherOrder), {
    status: 'checkout_approved', remaining_credits: 0, telegram_payment_charge_id: null,
  })
  assert.equal(await hasTelegramCreditOperation(db, `stars:purchase:${otherOrder}`), false)

  await db`UPDATE telegram_users SET free_readings_balance = 2147483647 WHERE telegram_id = 'other-buyer'`
  await assert.rejects(confirm({ orderId: otherOrder, telegramId: 'other-buyer', chargeId: 'overflow' }), { code: '22003' })
  assert.equal(await balance('other-buyer'), 2147483647)
  assert.equal((await order(otherOrder)).status, 'checkout_approved')
  assert.equal(await hasTelegramCreditOperation(db, `stars:purchase:${otherOrder}`), false)

  await confirm({ orderId: second, chargeId: 'charge-2' })
  await assert.rejects(db.begin((tx) => applyTelegramCreditInTransaction(
    tx, 'buyer', 3, 'stars_purchase', `stars:purchase:${first}`, first, second,
  )), /idempotency key/)
  await db`UPDATE telegram_stars_orders SET paid_at = (
    SELECT MAX(paid_at) FROM telegram_stars_orders WHERE telegram_id = 'buyer'
  ) WHERE telegram_id = 'buyer'`
  assert.equal(await balance(), 6)
  assert.equal(await balance('inviter'), 9, 'A purchase must not reward the referrer')

  const bonusReading = randomUUID()
  assert.equal((await spend(bonusReading)).starsOrderId, null)
  assert.equal((await order(first)).remaining_credits, 3)
  assert.equal((await compensate(bonusReading)).refunded, true)
  assert.equal(await balance(), 6)
  assert.equal((await spend(randomUUID())).starsOrderId, null)

  const firstReadings = [randomUUID(), randomUUID(), randomUUID()]
  const [a, duplicate, b, c] = await Promise.all([
    spend(firstReadings[0]), spend(firstReadings[0]), spend(firstReadings[1]), spend(firstReadings[2]),
  ])
  assert.ok([a, duplicate, b, c].every(({ starsOrderId }) => starsOrderId === first))
  assert.equal(Number(a.applied) + Number(duplicate.applied), 1)
  assert.equal((await order(first)).remaining_credits, 0)
  assert.equal((await order(second)).remaining_credits, 2)
  await assert.rejects(
    applyTelegramCredit(db, 'buyer', -1, 'free_credit_spend', `spend:buyer:${firstReadings[0]}`, randomUUID()),
    /idempotency key/,
  )
  await db`UPDATE telegram_credit_transactions SET amount = 2 WHERE idempotency_key = ${`stars:purchase:${first}`}`
  await assert.rejects(confirm(), /idempotency key/)
  await db`UPDATE telegram_credit_transactions SET amount = 3 WHERE idempotency_key = ${`stars:purchase:${first}`}`

  const saved = randomUUID()
  assert.equal((await spend(saved)).starsOrderId, second)
  await completeTelegramReading(db, 'buyer', saved, 'purchased reading')
  assert.equal(await getCompletedTelegramReading(db, 'buyer', saved), 'purchased reading')
  assert.equal((await spend(saved)).applied, false)
  assert.equal(await balance(), 1)
  assert.equal(await balance('inviter'), 10, 'The first completed purchased reading rewards the referrer')
  assert.deepEqual(await compensate(saved), { refunded: false, completed: true })

  const compensations = await Promise.all([compensate(firstReadings[0]), compensate(firstReadings[0])])
  assert.equal(compensations.filter(({ refunded }) => refunded).length, 1)
  assert.equal((await order(first)).remaining_credits, 1)
  assert.equal(await balance(), 2)
  await db`UPDATE telegram_stars_orders SET status = 'refund_pending' WHERE order_id = ${first}`
  assert.equal(await balance(), 1)
  assert.equal((await compensate(firstReadings[1])).refunded, true)
  assert.equal((await order(first)).remaining_credits, 2)
  assert.equal(await balance(), 1, 'Compensation in a reserved package must not increase available balance')
  await assertWallet(db, 'buyer', { total: 3, purchased: 3, reserved: 2 })
  const lastCredit = await Promise.allSettled([spend(randomUUID()), spend(randomUUID())])
  const accepted = lastCredit.filter(({ status }) => status === 'fulfilled')
  const rejected = lastCredit.filter(({ status }) => status === 'rejected')
  assert.equal(accepted.length, 1)
  assert.equal(accepted[0].value.starsOrderId, second)
  assert.equal(rejected.length, 1)
  assert.ok(rejected[0].reason instanceof TelegramCreditBalanceError)
  await assert.rejects(spend(randomUUID()), TelegramCreditBalanceError)

  // Simulate a finalized provider refund with the same lock order as production credit operations.
  await db.begin(async (tx) => {
    await tx`UPDATE telegram_users SET free_readings_balance = free_readings_balance - 2 WHERE telegram_id = 'buyer'`
    await tx`UPDATE telegram_stars_orders SET status = 'refunded', remaining_credits = 0, refunded_at = clock_timestamp()
      WHERE order_id = ${first}`
    await tx`INSERT INTO telegram_credit_transactions (telegram_id, amount, operation_type, idempotency_key, source_id, stars_order_id)
      VALUES ('buyer', -2, 'stars_refund', ${`stars:refund:${first}`}, ${first}, ${first})`
  })
  assert.equal((await compensate(firstReadings[2])).refunded, false)
  assert.equal((await compensate(firstReadings[2])).refunded, false)
  assert.equal(await isTelegramReadingCompensated(db, 'buyer', firstReadings[2]), true)
  assert.equal(await hasTelegramCreditOperation(db, `refund:buyer:${firstReadings[2]}`), false)
  await assert.rejects(completeTelegramReading(db, 'buyer', firstReadings[2], 'must not complete'), TelegramReadingRefundedError)
  assert.equal((await confirm()).applied, false, 'A delayed purchase event must not revive a refunded order')
  assert.equal(await balance(), 0)
  await assertWallet(db, 'buyer', { total: 0, purchased: 0, reserved: 0 })
}

async function assertWallet(db, user, expected) {
  const [row] = await db`
    SELECT u.free_readings_balance AS total,
      COALESCE(SUM(o.remaining_credits) FILTER (WHERE o.status IN ('paid', 'refund_pending')), 0)::int AS purchased,
      COALESCE(SUM(o.remaining_credits) FILTER (WHERE o.status = 'refund_pending'), 0)::int AS reserved,
      COUNT(*) FILTER (WHERE o.remaining_credits NOT BETWEEN 0 AND o.credits
        OR (o.status NOT IN ('paid', 'refund_pending') AND o.remaining_credits <> 0))::int AS invalid_packages
    FROM telegram_users u LEFT JOIN telegram_stars_orders o USING (telegram_id)
    WHERE u.telegram_id = ${user}
    GROUP BY u.free_readings_balance
  `
  assert.deepEqual(row, { ...expected, invalid_packages: 0 })
  assert.ok(row.total >= row.purchased && row.purchased >= row.reserved && row.reserved >= 0)
  assert.equal(await getAvailableTelegramCreditBalance(db, user), row.total - row.reserved)
}

async function testConcurrentCredits(db) {
  const user = 'concurrent-buyer'
  const rival = 'concurrent-rival'
  const invitee = 'concurrent-invitee'
  const orderId = randomUUID()
  const rivalOrderId = randomUUID()
  const firstReading = randomUUID()
  await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES
    (${user}, ${user}, 1), (${rival}, ${rival}, 0), (${invitee}, ${invitee}, 1)`
  await db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES (${invitee}, ${user})`
  await db`
    INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr,
      status, pre_checkout_query_id, expires_at)
    VALUES
      (${orderId}, ${user}, ${orderId}, 'test-package', 2, 1, 'checkout_approved', ${orderId}, NOW() + interval '1 hour'),
      (${rivalOrderId}, ${rival}, ${rivalOrderId}, 'test-package', 2, 1, 'checkout_approved', ${rivalOrderId}, NOW() + interval '1 hour')
  `
  const purchase = (id, telegramId, chargeId) =>
    confirmTelegramStarsPurchase(db, { orderId: id, telegramId, chargeId, amount: 1, currency: 'XTR' })
  const spend = (telegramId, readingId) =>
    applyTelegramCredit(db, telegramId, -1, 'free_credit_spend', `spend:${telegramId}:${readingId}`, readingId)
  const [, debit] = await Promise.all([purchase(orderId, user, 'concurrent-topup'), spend(user, firstReading)])
  assert.equal(debit.starsOrderId, null)
  await assertWallet(db, user, { total: 2, purchased: 2, reserved: 0 })
  await assertWallet(db, rival, { total: 0, purchased: 0, reserved: 0 })

  const oldKey = `spend:${user}:${firstReading}`
  await assert.rejects(applyTelegramCredit(db, rival, -1, 'free_credit_spend', oldKey, firstReading), /idempotency key/)
  await assert.rejects(applyTelegramCredit(db, user, 1, 'initial_free_credit', oldKey, firstReading), /idempotency key/)
  assert.equal((await spend(user, firstReading)).applied, false)
  await assertWallet(db, user, { total: 2, purchased: 2, reserved: 0 })
  await assertWallet(db, rival, { total: 0, purchased: 0, reserved: 0 })

  const inviteeReading = randomUUID()
  await spend(invitee, inviteeReading)
  const concurrentReading = randomUUID()
  const [, concurrentDebit] = await Promise.all([
    completeTelegramReading(db, invitee, inviteeReading, 'first successful reading'),
    spend(user, concurrentReading),
  ])
  const cameFromPackage = concurrentDebit.starsOrderId === orderId
  assert.ok(cameFromPackage || concurrentDebit.starsOrderId === null)
  await assertWallet(db, user, { total: 2, purchased: cameFromPackage ? 1 : 2, reserved: 0 })
  await assertWallet(db, invitee, { total: 0, purchased: 0, reserved: 0 })
  const [reward] = await db`
    SELECT telegram_id, amount, operation_type, source_id, stars_order_id
    FROM telegram_credit_transactions WHERE idempotency_key = ${`referral:${invitee}`}
  `
  assert.deepEqual(reward, {
    telegram_id: user, amount: 1, operation_type: 'referral_reward', source_id: invitee, stars_order_id: null,
  })

  const competingOrder = randomUUID()
  await db`
    INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr,
      status, pre_checkout_query_id, expires_at)
    VALUES (${competingOrder}, ${user}, ${competingOrder}, 'test-package', 2, 1, 'checkout_approved',
      ${competingOrder}, NOW() + interval '1 hour')
  `
  const contest = await Promise.allSettled([
    purchase(competingOrder, user, 'shared-charge'), purchase(rivalOrderId, rival, 'shared-charge'),
  ])
  const winner = contest.findIndex(({ status }) => status === 'fulfilled')
  assert.notEqual(winner, -1)
  assert.equal(contest[winner].value.applied, true)
  assert.equal(contest[1 - winner].status, 'rejected')
  assert.ok(contest[1 - winner].reason instanceof TelegramStarsPaymentConflictError)
  const receipts = await db`
    SELECT o.order_id, o.status, o.remaining_credits, c.amount, c.stars_order_id
    FROM telegram_stars_orders o LEFT JOIN telegram_credit_transactions c
      ON c.stars_order_id = o.order_id AND c.operation_type = 'stars_purchase'
    WHERE o.order_id IN (${competingOrder}, ${rivalOrderId})
  `
  assert.equal(receipts.length, 2)
  const winnerId = [competingOrder, rivalOrderId][winner]
  for (const receipt of receipts) {
    const isWinner = receipt.order_id === winnerId
    assert.deepEqual(receipt, {
      order_id: receipt.order_id, status: isWinner ? 'paid' : 'checkout_approved', remaining_credits: isWinner ? 2 : 0,
      amount: isWinner ? 2 : null, stars_order_id: isWinner ? winnerId : null,
    })
  }
  await assertWallet(db, user, {
    total: winner === 0 ? 4 : 2,
    purchased: (cameFromPackage ? 1 : 2) + (winner === 0 ? 2 : 0),
    reserved: 0,
  })
  await assertWallet(db, rival, { total: winner === 1 ? 2 : 0, purchased: winner === 1 ? 2 : 0, reserved: 0 })
}

test('Telegram client preserves attempt ID through bounded recovery and refresh failure', { skip: webhookOnly || refundsOnly }, async () => {
  const values = new Map()
  const storage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
  }
  let idCreationCount = 0
  const readingId = getOrCreateTelegramReadingId(storage, () => {
    idCreationCount += 1
    return 'attempt-1'
  })
  assert.equal(readingId, 'attempt-1')

  const requestIds = []
  let requestCount = 0
  const result = await requestTelegramReadingWithRecovery(async () => {
    requestIds.push(getOrCreateTelegramReadingId(storage, () => 'unexpected-new-id'))
    requestCount += 1
    if (requestCount === 1) throw Object.assign(new Error('Cloudflare timeout'), { statusCode: 524 })
    if (requestCount === 2) return { status: 'processing', retryAfterMs: 1 }
    return { status: 'completed', interpretation: 'restored result', freeReadingsBalance: 0 }
  }, { sleep: async () => {} })
  assert.equal(result.interpretation, 'restored result')
  assert.deepEqual(requestIds, ['attempt-1', 'attempt-1', 'attempt-1'])
  assert.equal(idCreationCount, 1)

  const originalError = new Error('reading failed')
  let refreshed = false
  await assert.rejects(
    runWithTelegramStateRefreshOnError(
      async () => { throw originalError },
      async () => { refreshed = true; throw new Error('state refresh failed') },
    ),
    (error) => error === originalError,
  )
  assert.equal(refreshed, true)
  assert.equal(getConfirmedTelegramReadingState({ data: { readingState: 'refunded' } }), 'refunded')
})
