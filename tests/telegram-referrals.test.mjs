import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import postgres from 'postgres'
import {
  applyTelegramCredit,
  completeTelegramReading,
  completeTelegramReadingInTransaction,
  getCompletedTelegramReading,
  hasTelegramCreditOperation,
  isTelegramReadingIdOwnedByAnotherUser,
  refundTelegramReading,
  refundTelegramReadingInTransaction,
  TelegramCreditBalanceError,
  TelegramReadingIdConflictError,
  TelegramReadingRefundedError,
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

test('Telegram credit and referral transactions are idempotent in PostgreSQL', async () => {
  if (!testDatabaseUrl) {
    throw new Error('TEST_DATABASE_URL must be provided explicitly; the test does not load .env.')
  }

  const parsedUrl = new URL(testDatabaseUrl)
  const databaseName = decodeURIComponent(parsedUrl.pathname.slice(1))
  assert.doesNotMatch(databaseName, /prod/i, 'Refusing to run against a production-named database')
  const testIdentity = databaseIdentity(testDatabaseUrl)
  const allowedIdentities = parseDatabaseAllowlist(process.env.TEST_DATABASE_ALLOWLIST)
  assert.ok(allowedIdentities.has(testIdentity), 'TEST_DATABASE_URL does not match TEST_DATABASE_ALLOWLIST; refusing to run SQL')

  for (const variable of ['DATABASE_URL', 'DATABASE_URL_POOLED']) {
    const applicationDatabaseUrl = process.env[variable]
    if (applicationDatabaseUrl) {
      assert.notEqual(
        testIdentity,
        databaseIdentity(applicationDatabaseUrl),
        `Refusing to run tests against the database configured by ${variable}`,
      )
    }
  }

  const admin = postgres(testDatabaseUrl, { max: 1, prepare: false })
  const schema = `telegram_referral_test_${randomUUID().replaceAll('-', '')}`
  await admin.unsafe(`CREATE SCHEMA "${schema}"`)

  const pool = postgres(testDatabaseUrl, { max: 8, prepare: false })
  const db = (strings, ...values) => pool.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
    return tx(strings, ...values)
  })
  db.begin = (run) => pool.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
    return run(tx)
  })
  const withSchemaConnection = async (run) => {
    return run(db)
  }

  try {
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

    await withSchemaConnection((db) => db`INSERT INTO telegram_referrals (referred_user_id, referrer_user_id) VALUES
      ('referred-a', 'inviter'), ('referred-b', 'inviter')`)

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
  } finally {
    await pool.end({ timeout: 5 })
    await admin.unsafe(`DROP SCHEMA "${schema}" CASCADE`)
    await admin.end({ timeout: 5 })
  }
})

test('Telegram client preserves attempt ID through bounded recovery and refresh failure', async () => {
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
