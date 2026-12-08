import { randomUUID } from 'node:crypto'
import type { Sql, TransactionSql } from 'postgres'
import { applyTelegramCreditInTransaction, getAvailableTelegramCreditBalance } from './telegram-credits'
import { runTelegramReadingAttempt, getTelegramReadingOutcome } from './telegram-reading-attempts'
import { recoverExpiredTelegramReadings, recoverTelegramReading } from './telegram-reading-recovery'
import { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } from './telegram-stars-checkout'

const QUEUE_SIZE = 5
type Sample = { phase: string; ms: number; ok: boolean; code?: string }
type OpenPool = () => Sql

class ProbeError extends Error {
  constructor(readonly code: string) { super(code) }
}

function requireProbe(condition: unknown, code: string): asserts condition {
  if (!condition) throw new ProbeError(code)
}

function safeCode(error: unknown) {
  if (error instanceof ProbeError) return error.code
  const value = error as { code?: unknown; statusCode?: number; cause?: { errors?: unknown[] } } | null
  const cause = value?.cause?.errors?.at(-1) as { code?: unknown } | undefined
  const code = value?.code ?? cause?.code
  if (typeof code === 'string' && (/^[0-9A-Z]{5}$/.test(code)
    || ['CONNECT_TIMEOUT', 'CONNECTION_CLOSED', 'CONNECTION_DESTROYED', 'CONNECTION_ENDED', 'ENOTFOUND',
      'EAI_AGAIN', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].includes(code))) return code
  return value?.statusCode === 503 ? 'CHECKOUT_UNAVAILABLE' : 'DB_OR_ASSERTION_ERROR'
}

export async function runPreviewDatabaseProbe(openMain: OpenPool, openCheckout: OpenPool) {
  const main = openMain()
  let checkout: Sql | undefined
  const samples: Sample[] = []
  const started = performance.now()
  const runId = randomUUID()
  const user = `preview-${runId}`
  const orderId = randomUUID()
  let claimAttempted = false
  let cleanup: 'not_needed' | 'complete' | 'manual_required' = 'not_needed'
  let queueRecovered: number | undefined
  let activePhase = 'cold_connection'
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  const ms = (from: number) => Math.round(performance.now() - from)
  async function measure<T>(phase: string, run: () => Promise<T>) {
    controller.signal.throwIfAborted()
    activePhase = phase
    const from = performance.now()
    try {
      const value = await run()
      controller.signal.throwIfAborted()
      samples.push({ phase, ms: ms(from), ok: true })
      return value
    } catch (error) {
      if (!controller.signal.aborted) samples.push({ phase, ms: ms(from), ok: false, code: safeCode(error) })
      throw error
    }
  }

  async function seedExpired(count: number) {
    return main.begin(async (tx) => {
      const ids = Array.from({ length: count }, () => randomUUID())
      for (const id of ids) {
        controller.signal.throwIfAborted()
        await applyTelegramCreditInTransaction(tx, user, -1, 'free_credit_spend', `spend:${user}:${id}`, id)
        await tx`
          INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
          VALUES (${id}, ${user}, 'processing', ${randomUUID()}, clock_timestamp() - interval '1 minute')
        `
      }
      return ids
    })
  }

  async function generate(mockFails: boolean, loseAck: boolean) {
    const id = randomUUID()
    let calls = 0
    let transactions = 0
    let finalizationStarted = performance.now()
    const generationStarted = finalizationStarted
    const sql = new Proxy(main, {
      get(target, property, receiver) {
        if (property !== 'begin' || !loseAck) return Reflect.get(target, property, receiver)
        return async (run: (tx: TransactionSql) => Promise<unknown>) => {
          const number = ++transactions
          const result = await target.begin(run)
          if (number === 2) throw new ProbeError('SYNTHETIC_COMMIT_ACK_LOST')
          return result
        }
      },
    })
    const outcome = await runTelegramReadingAttempt(sql, user, id, async () => {
      calls++
      samples.push({ phase: mockFails ? 'reserve_for_failure' : 'reserve_and_confirm', ms: ms(generationStarted), ok: true })
      finalizationStarted = performance.now()
      if (mockFails) throw new ProbeError('SYNTHETIC_AI_FAILURE')
      return 'Synthetic Preview probe result'
    })
    requireProbe(calls === 1, 'AI_CALLBACK_COUNT')
    requireProbe(!loseAck || transactions >= 2, 'COMMIT_ACK_NOT_SIMULATED')
    requireProbe(outcome.status === (mockFails ? 'refunded' : 'completed'), 'FINALIZATION_NOT_CONFIRMED')
    samples.push({ phase: mockFails ? 'compensation_commit' : 'success_commit_confirmation', ms: ms(finalizationStarted), ok: true })
    return id
  }

  const work = async () => {
    await measure('cold_connection', async () => { const connection = await main.reserve(); connection.release() })
    await measure('warm_connection', async () => { const connection = await main.reserve(); connection.release() })
    await measure('simple_transaction', async () => {
      const started = performance.now()
      let beforeCommit = started
      await main.begin(async (tx) => {
        const beforeSql = performance.now()
        samples.push({ phase: 'simple_begin', ms: ms(started), ok: true })
        await tx`SELECT 1`
        samples.push({ phase: 'simple_sql', ms: ms(beforeSql), ok: true })
        beforeCommit = performance.now()
      })
      samples.push({ phase: 'simple_commit', ms: ms(beforeCommit), ok: true })
    })
    await measure('claim_empty_fixture', async () => {
      claimAttempted = true
      await main.begin(async (tx) => {
        const [scope] = await tx`SELECT current_schema() AS schema, current_user AS role`
        requireProbe(scope?.schema === 'taro_preview_diagnostics' && scope.role === 'taro_preview_probe', 'FIXTURE_SCOPE_MISMATCH')
        const [claimed] = await tx`
          UPDATE taro_preview_diagnostics.probe_control SET run_id = ${runId}
          WHERE singleton AND run_id IS NULL RETURNING singleton
        `
        requireProbe(claimed, 'FIXTURE_ALREADY_USED')
        const [empty] = await tx`
          SELECT NOT EXISTS (SELECT 1 FROM telegram_users) AND NOT EXISTS (SELECT 1 FROM telegram_readings)
            AND NOT EXISTS (SELECT 1 FROM telegram_credit_transactions) AND NOT EXISTS (SELECT 1 FROM telegram_stars_orders)
            AND NOT EXISTS (SELECT 1 FROM telegram_referrals) AND NOT EXISTS (SELECT 1 FROM telegram_stars_refund_attempts)
            AND NOT EXISTS (SELECT 1 FROM telegram_stars_reconciliation_incidents)
            AND NOT EXISTS (SELECT 1 FROM telegram_stars_webhook_incidents) AS clean
        `
        requireProbe(empty?.clean, 'FIXTURE_NOT_EMPTY')
        await tx`
          INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES (${user}, ${runId}, 8)
        `
        await tx`
          INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr, expires_at)
          VALUES (${orderId}, ${user}, ${runId}, 'single', 1, 1, clock_timestamp() + interval '5 minutes')
        `
      })
    })

    try {
      await measure('checkout_production_budget', async () => {
        checkout = openCheckout()
        const pool = checkout
        const timings: { phase: string; ms: number }[] = []
        const approved = await runTelegramCheckoutWithBudget(async (signal) => {
          const stop = () => { void pool.end({ timeout: 0 }).catch(() => {}) }
          signal.addEventListener('abort', stop, { once: true })
          try {
            return await approveTelegramStarsCheckout(pool, {
              id: runId, orderId, telegramId: user, amount: 1, currency: 'XTR',
            }, signal, (phase, duration) => timings.push({
              phase: `checkout_${phase}`, ms: Math.round(duration),
            }))
          } finally {
            signal.removeEventListener('abort', stop)
          }
        })
        requireProbe(approved, 'CHECKOUT_NOT_APPROVED')
        samples.push(...timings.map((timing) => ({ ...timing, ok: true })))
      })
    } catch {
      // A checkout timeout on the same link must not hide the generation results.
      controller.signal.throwIfAborted()
    } finally {
      await checkout?.end({ timeout: 0 })
    }

    const success = await measure('success_with_lost_commit_ack', () => generate(false, true))
    await measure('result_and_single_debit_replay', async () => {
      let replayCalls = 0
      const replay = await runTelegramReadingAttempt(main, user, success, async () => {
        replayCalls++
        throw new ProbeError('UNEXPECTED_REPLAY')
      })
      const [debits] = await main`
        SELECT count(*)::int AS count FROM telegram_credit_transactions
        WHERE telegram_id = ${user} AND source_id = ${success} AND operation_type = 'free_credit_spend'
      `
      requireProbe(replayCalls === 0 && replay.status === 'completed' && replay.interpretation === 'Synthetic Preview probe result'
        && debits?.count === 1 && await getAvailableTelegramCreditBalance(main, user) === 7, 'RESULT_REPLAY_MISMATCH')
    })
    const failed = await measure('failed_generation', () => generate(true, false))
    await measure('verify_compensation', async () => {
      const result = await recoverTelegramReading(main, user, failed)
      requireProbe(result.status === 'failed' && result.creditOutcome === 'credited'
        && result.freeReadingsBalance === 7, 'COMPENSATION_NOT_CONFIRMED')
    })
    const [expired] = await measure('seed_expired', () => seedExpired(1))
    await measure('recover_expired', async () => {
      const result = await recoverTelegramReading(main, user, expired!)
      requireProbe(result.status === 'failed' && result.reason === 'lease_expired'
        && result.creditOutcome === 'credited' && result.freeReadingsBalance === 7, 'EXPIRY_NOT_CONFIRMED')
    })
    const queue = await measure('seed_queue', () => seedExpired(QUEUE_SIZE))
    await measure('recover_queue_production_budget', async () => {
      const report = await recoverExpiredTelegramReadings(main, { dryRun: false, limit: QUEUE_SIZE })
      queueRecovered = report.recovered
      requireProbe(report.recovered === QUEUE_SIZE && report.failed === 0 && !report.hasMore, 'QUEUE_INCOMPLETE')
    })
    await measure('verify_queue', async () => {
      for (const id of queue) {
        controller.signal.throwIfAborted()
        requireProbe((await getTelegramReadingOutcome(main, user, id))?.status === 'refunded', 'QUEUE_RESULT_UNCONFIRMED')
      }
      requireProbe(await getAvailableTelegramCreditBalance(main, user) === 7, 'QUEUE_BALANCE_MISMATCH')
    })
  }

  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const error = new ProbeError('PROBE_DEADLINE')
        controller.abort(error)
        void main.end({ timeout: 0 }).catch(() => {})
        void checkout?.end({ timeout: 0 }).catch(() => {})
        reject(error)
      }, 45_000)
    })
    await Promise.race([work(), deadline])
  } catch (error) {
    if (controller.signal.aborted || !samples.some((sample) => sample.phase === activePhase && !sample.ok)) {
      samples.push({ phase: activePhase, ms: ms(started), ok: false, code: safeCode(error) })
    }
  } finally {
    clearTimeout(timer)
    await Promise.allSettled([main.end({ timeout: 0 }), checkout?.end({ timeout: 0 })])
    if (claimAttempted) {
      const cleaner = openMain()
      const cleanupStarted = performance.now()
      const timeout = setTimeout(() => { void cleaner.end({ timeout: 0 }).catch(() => {}) }, 10_000)
      try {
        cleanup = await cleaner.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '1s'`
          await tx`SET LOCAL statement_timeout = '3s'`
          const [own] = await tx`
            SELECT singleton FROM taro_preview_diagnostics.probe_control WHERE run_id = ${runId} FOR UPDATE
          `
          if (!own) return 'not_needed'
          // Explicit fixture tables only. Never use CASCADE.
          await tx`
            TRUNCATE taro_preview_diagnostics.telegram_users, taro_preview_diagnostics.telegram_readings,
              taro_preview_diagnostics.telegram_credit_transactions, taro_preview_diagnostics.telegram_stars_orders,
              taro_preview_diagnostics.telegram_referrals, taro_preview_diagnostics.telegram_stars_refund_attempts,
              taro_preview_diagnostics.telegram_stars_reconciliation_incidents,
              taro_preview_diagnostics.telegram_stars_webhook_incidents
          `
          return 'complete'
        })
        samples.push({ phase: 'cleanup', ms: ms(cleanupStarted), ok: true })
      } catch (error) {
        cleanup = 'manual_required'
        samples.push({ phase: 'cleanup', ms: ms(cleanupStarted), ok: false, code: safeCode(error) })
      } finally {
        clearTimeout(timeout)
        await cleaner.end({ timeout: 0 }).catch(() => {})
      }
    }
  }
  return { ok: samples.every(({ ok }) => ok), durationMs: ms(started), queueSize: QUEUE_SIZE, queueRecovered, cleanup, samples }
}
