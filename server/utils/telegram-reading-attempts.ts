import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'
import type { SavedReadingMetadata } from '../../shared/types/saved-telegram-reading'
import {
  applyTelegramCreditInTransaction,
  getAvailableTelegramCreditBalance,
  lockTelegramCreditUser,
  readReadingJournal,
  refundTelegramReadingInTransaction,
  requireReadingId,
  rewardFirstTelegramReadingInTransaction,
  TelegramCreditBalanceError,
  TelegramCreditIdempotencyConflictError,
  TelegramReadingIdConflictError,
} from './telegram-credits'

export const TELEGRAM_READING_AI_TIMEOUT_MS = 105_000
const LEASE_SECONDS = 150
const FINALIZATION_RESERVE_MS = 5_000

export class TelegramReadingUnavailableError extends Error {
  constructor(options?: ErrorOptions) {
    super('Telegram reading state could not be confirmed', options)
    this.name = 'TelegramReadingUnavailableError'
  }
}
export class TelegramLegacyReadingPendingError extends Error {}

type FailureReason = 'generation_failed' | 'lease_expired' | 'legacy_interrupted'
type Outcome =
  | { status: 'completed'; interpretation: string; readingId: string; freeReadingsBalance: number }
  | { status: 'processing'; readingId: string; retryAfterMs: number }
  | { status: 'refunded'; readingId: string; reason: FailureReason | 'already_refunded'; transitioned?: true }

type ReadingKey = { telegramId: string; readingId: string }
type ReadingOwner = ReadingKey & { token: string }
type ReadingRow = {
  telegram_id: string
  generation_state: 'processing' | 'completed' | 'failed' | null
  interpretation: string | null
  failure_reason: FailureReason | null
}

async function readAttempt(sql: Sql | TransactionSql, { telegramId, readingId }: ReadingKey) {
  const [row] = await sql<ReadingRow[]>`
    SELECT telegram_id, generation_state, interpretation, failure_reason
    FROM telegram_readings WHERE reading_id = ${readingId}
  `
  if (row && row.telegram_id !== telegramId) throw new TelegramReadingIdConflictError()
  return row
}

async function attemptOutcome(sql: Sql | TransactionSql, key: ReadingKey, row: ReadingRow): Promise<Outcome> {
  const { telegramId, readingId } = key
  if (row.interpretation && (row.generation_state === 'completed' || row.generation_state === null)) {
    return { status: 'completed', readingId, interpretation: row.interpretation,
      freeReadingsBalance: await getAvailableTelegramCreditBalance(sql, telegramId) }
  }
  if (row.generation_state === 'processing') return { status: 'processing', readingId, retryAfterMs: 1500 }
  if (row.generation_state === 'failed' && row.failure_reason) {
    const { debit, compensation } = await readReadingJournal(sql, telegramId, readingId)
    if (!debit || (!compensation && !debit.compensation_skipped_at)) throw new TelegramReadingUnavailableError()
    return { status: 'refunded', readingId, reason: row.failure_reason }
  }
  throw new TelegramReadingIdConflictError()
}

export async function getTelegramReadingOutcome(sql: Sql, telegramId: string, id: string) {
  const key = { telegramId, readingId: requireReadingId(id) }
  const row = await readAttempt(sql, key)
  return row ? attemptOutcome(sql, key, row) : undefined
}

async function reserveAttempt(sql: Sql, key: ReadingOwner, metadata?: SavedReadingMetadata) {
  const { telegramId, readingId, token } = key
  return sql.begin(async (tx) => {
    await lockTelegramCreditUser(tx, telegramId)
    const prior = await readAttempt(tx, key)
    if (prior) return attemptOutcome(tx, key, prior)

    const { debit, compensation } = await readReadingJournal(tx, telegramId, readingId, true)
    if (debit) {
      if (compensation || debit.compensation_skipped_at) {
        return { status: 'refunded', readingId, reason: 'already_refunded' } as const
      }
      throw new TelegramLegacyReadingPendingError()
    }

    const [claimed] = await tx`
      INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at
        ${metadata ? tx`, locale, spread_id, spread_name, cards` : tx``})
      VALUES (${readingId}, ${telegramId}, 'processing', ${token}, clock_timestamp() + ${LEASE_SECONDS} * interval '1 second'
        ${metadata ? tx`, ${metadata.locale ?? 'ru'}, ${metadata.spreadId}, ${metadata.spreadName}, ${tx.json(metadata.cards)}` : tx``})
      ON CONFLICT (reading_id) DO NOTHING
      RETURNING reading_id
    `
    if (!claimed) {
      const winner = await readAttempt(tx, key)
      if (!winner) throw new TelegramReadingUnavailableError()
      return attemptOutcome(tx, key, winner)
    }
    await applyTelegramCreditInTransaction(tx, telegramId, -1, 'free_credit_spend',
      `spend:${telegramId}:${readingId}`, readingId, null, token)
    return undefined
  })
}

async function ownedLeaseBudget(sql: Sql, { telegramId, readingId, token }: ReadingOwner) {
  const started = performance.now()
  const { debit, compensation } = await readReadingJournal(sql, telegramId, readingId)
  if (!debit || compensation || debit.compensation_skipped_at) return 0
  const [owned] = await sql<{ milliseconds: number }[]>`
    SELECT (EXTRACT(EPOCH FROM lease_expires_at - clock_timestamp()) * 1000)::double precision AS milliseconds
    FROM telegram_readings
    WHERE reading_id = ${readingId} AND telegram_id = ${telegramId}
      AND generation_state = 'processing' AND generation_owner = ${token}
      AND lease_expires_at > clock_timestamp()
  `
  return owned ? Math.floor(owned.milliseconds - (performance.now() - started) - FINALIZATION_RESERVE_MS) : 0
}

async function lockAttempt(tx: TransactionSql, { telegramId, readingId }: ReadingKey) {
  await lockTelegramCreditUser(tx, telegramId)
  await tx`SELECT reading_id FROM telegram_readings WHERE reading_id = ${readingId} AND telegram_id = ${telegramId} FOR UPDATE`
}

type Transition =
  | { kind: 'succeed'; token: string; interpretation: string }
  | { kind: 'fail'; token: string }
  | { kind: 'expire' }

async function finalize(sql: Sql, key: ReadingKey, transition: Transition): Promise<Outcome> {
  const { telegramId, readingId } = key
  const expiry = transition.kind === 'expire'
  const token = expiry ? null : transition.token
  let phase = 'acquire_begin'
  const started = performance.now()
  let phaseStarted = started
  const timings: Record<string, number> = {}
  const move = (next: string) => {
    timings[phase] = Math.round(performance.now() - phaseStarted)
    phaseStarted = performance.now()
    phase = next
  }
  try {
    return await sql.begin(async (tx) => {
      move('sql_setup')
      try {
        if (expiry) {
          await tx`SELECT set_config('lock_timeout', '400ms', true), set_config('statement_timeout', '1000ms', true)`
        }
        move('lock')
        await lockAttempt(tx, key)
        move('sql')
        const row = await readAttempt(tx, key)
        if (!row) throw new TelegramReadingUnavailableError()
        if (row.generation_state !== 'processing') return await attemptOutcome(tx, key, row)

        const { debit, compensation } = await readReadingJournal(tx, telegramId, readingId)
        if (!debit || compensation || debit.compensation_skipped_at) throw new TelegramReadingUnavailableError()
        const interpretation = transition.kind === 'succeed' ? transition.interpretation : null
        const reason = transition.kind === 'succeed' ? null : expiry ? 'lease_expired' : 'generation_failed'
        const [written] = await tx<ReadingRow[]>`
          UPDATE telegram_readings
          SET generation_state = ${reason ? 'failed' : 'completed'}, interpretation = ${interpretation},
            finalized_at = clock_timestamp(), generation_owner = NULL, lease_expires_at = NULL,
            recovery_retry_at = NULL, failure_reason = ${reason}
          WHERE reading_id = ${readingId} AND telegram_id = ${telegramId} AND generation_state = 'processing'
            AND ((${expiry} AND lease_expires_at <= clock_timestamp())
              OR (NOT ${expiry} AND generation_owner = ${token}::uuid AND lease_expires_at > clock_timestamp()))
          RETURNING telegram_id, generation_state, interpretation, failure_reason
        `
        if (!written) {
          const current = await readAttempt(tx, key)
          if (!current) throw new TelegramReadingUnavailableError()
          return await attemptOutcome(tx, key, current)
        }
        if (reason) await refundTelegramReadingInTransaction(tx, telegramId, readingId)
        else await rewardFirstTelegramReadingInTransaction(tx, telegramId, readingId)
        const outcome = await attemptOutcome(tx, key, written)
        return expiry && outcome.status === 'refunded' ? { ...outcome, transitioned: true as const } : outcome
      } catch (error) {
        logFinalizationFailure(readingId, transition.kind, phase, error, phaseStarted, timings)
        move('rollback')
        throw error
      } finally {
        if (phase !== 'rollback') move('commit')
      }
    })
  } catch (error) {
    logFinalizationFailure(readingId, transition.kind, phase, error, phaseStarted, timings)
    throw error
  }
}

function databaseErrorFields(error: unknown) {
  const candidate = error as { code?: unknown; name?: unknown; constraint_name?: unknown } | null
  const safe = (value: unknown) => typeof value === 'string' && /^[a-zA-Z0-9_]{1,40}$/.test(value) ? value : undefined
  const code = safe(candidate?.code)
  const isPostgresError = candidate?.name === 'PostgresError'
  return {
    type: safe(candidate?.name) ?? 'Unknown',
    code,
    sqlstate: isPostgresError && code && /^[0-9A-Z]{5}$/.test(code) ? code : undefined,
    constraint: isPostgresError && typeof candidate.constraint_name === 'string'
      && /^[A-Za-z0-9_]{1,63}$/.test(candidate.constraint_name) ? candidate.constraint_name : undefined,
  }
}

export function logTelegramReadingDatabaseFailure(phase: string, readingId: string, error: unknown) {
  console.error('Telegram reading database operation failed', { phase, readingId, ...databaseErrorFields(error) })
}

function logFinalizationFailure(readingId: string, kind: Transition['kind'], phase: string, error: unknown, started: number,
  timings?: Record<string, number>) {
  console.warn('telegram_reading_finalize_error', {
    readingId, kind, phase, ...databaseErrorFields(error),
    elapsedMs: Math.round(performance.now() - started), timings,
  })
}

async function finalizeWithConfirmation(sql: Sql, key: ReadingKey, transition: Transition) {
  try {
    return await finalize(sql, key, transition)
  } catch (firstError) {
    const started = performance.now()
    let phase = 'confirmation_read'
    try {
      const snapshot = await getTelegramReadingOutcome(sql, key.telegramId, key.readingId)
      console.info('telegram_reading_finalize_confirmation', {
        kind: transition.kind, phase, state: snapshot?.status ?? 'absent', elapsedMs: Math.round(performance.now() - started),
      })
      if (snapshot && snapshot.status !== 'processing') return snapshot
      phase = 'confirmation_retry'
      return await finalize(sql, key, transition)
    } catch (error) {
      logFinalizationFailure(key.readingId, transition.kind, phase, error, started)
      throw new TelegramReadingUnavailableError({ cause: new AggregateError([firstError, error], 'Reading finalization attempts failed') })
    }
  }
}

export function expireTelegramReadingAttempt(sql: Sql, telegramId: string, id: string) {
  return finalizeWithConfirmation(sql, { telegramId, readingId: requireReadingId(id) }, { kind: 'expire' })
}

export function completeTelegramReadingAttempt(sql: Sql, telegramId: string, id: string, token: string, interpretation: string) {
  return finalizeWithConfirmation(sql, { telegramId, readingId: requireReadingId(id) },
    { kind: 'succeed', token, interpretation })
}

export function failTelegramReadingAttempt(sql: Sql, telegramId: string, id: string, token: string) {
  return finalizeWithConfirmation(sql, { telegramId, readingId: requireReadingId(id) }, { kind: 'fail', token })
}

export async function runTelegramReadingAttempt(sql: Sql, telegramId: string, id: string,
  generate: (timeoutMs: number) => Promise<string>, metadata?: SavedReadingMetadata) {
  const key = { telegramId, readingId: requireReadingId(id), token: randomUUID() }
  let acknowledged = false
  try {
    const snapshot = await reserveAttempt(sql, key, metadata)
    if (snapshot) return snapshot
    acknowledged = true
  } catch (error) {
    if (error instanceof TelegramCreditBalanceError || error instanceof TelegramReadingIdConflictError
      || error instanceof TelegramCreditIdempotencyConflictError || error instanceof TelegramLegacyReadingPendingError) throw error
    logTelegramReadingDatabaseFailure('reserve_attempt', key.readingId, error)
  }

  let budget: number
  try {
    budget = await ownedLeaseBudget(sql, key)
  } catch (error) {
    logTelegramReadingDatabaseFailure('verify_owned_lease', key.readingId, error)
    throw new TelegramReadingUnavailableError()
  }
  if (budget <= 0) {
    if (!acknowledged) throw new TelegramReadingUnavailableError()
    return { status: 'processing', readingId: key.readingId, retryAfterMs: 1500 } as const
  }

  let interpretation: string
  try {
    interpretation = await generate(Math.min(budget, TELEGRAM_READING_AI_TIMEOUT_MS))
  } catch {
    return failTelegramReadingAttempt(sql, telegramId, key.readingId, key.token)
  }
  return completeTelegramReadingAttempt(sql, telegramId, key.readingId, key.token, interpretation)
}
