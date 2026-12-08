import type { ICard, ICardLayout } from '~~/shared/types'
import { generateDeepSeekInterpretation } from '../../utils/deepseek'
import { useDatabase } from '../../utils/database'
import { requireTelegramUser } from '../../utils/telegram-auth'
import { resolveReadingSelection } from '../../utils/reading-catalog'
import { isResilienceBuild, resilienceSettings, resilienceStop, resilienceTrace } from '../../utils/vercel-resilience'
import {
  getTelegramReadingOutcome,
  runTelegramReadingAttempt,
  TELEGRAM_READING_AI_TIMEOUT_MS,
  TelegramLegacyReadingPendingError,
  TelegramReadingUnavailableError,
} from '../../utils/telegram-reading-attempts'
import {
  applyTelegramCredit,
  canonicalTelegramReadingId,
  completeTelegramReadingInTransaction,
  getCompletedTelegramReading,
  getAvailableTelegramCreditBalance,
  isTelegramReadingCompensated,
  isTelegramReadingIdOwnedByAnotherUser,
  refundTelegramReadingInTransaction,
  TelegramCreditBalanceError,
  TelegramCreditIdempotencyConflictError,
  TelegramReadingIdConflictError,
  TelegramReadingRefundedError,
  withTelegramReadingLock,
} from '../../utils/telegram-credits'

type TelegramReadingOutcome =
  | { status: 'completed'; interpretation: string; readingId: string; freeReadingsBalance: number }
  | { status: 'refunded'; reason: 'generation_failed' | 'id_conflict' | 'already_refunded' }

function rethrowReadingConflict(error: unknown) {
  if (error instanceof TelegramCreditIdempotencyConflictError || error instanceof TelegramReadingIdConflictError) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Reading ID conflicts with an existing reading or credit operation',
      data: { readingState: 'id_conflict' },
    })
  }
}

function rethrowManagedReadingError(error: unknown): never {
  rethrowReadingConflict(error)
  if (error instanceof TelegramCreditBalanceError) {
    throw createError({ statusCode: 409, statusMessage: 'No free readings remain',
      data: { readingState: 'insufficient_credit' } })
  }
  if (error instanceof TelegramLegacyReadingPendingError) {
    throw createError({ statusCode: 503, statusMessage: 'Previous reading requires reconciliation',
      data: { readingState: 'legacy_pending' } })
  }
  if (!(error instanceof TelegramReadingUnavailableError)) console.error('Telegram reading database operation failed')
  throw createError({ statusCode: 503, statusMessage: 'Reading outcome could not be confirmed' })
}

export default defineEventHandler(async (event) => {
  const user = requireTelegramUser(event)
  const body = await readBody<{
    cards?: ICard[]
    layout?: ICardLayout
    question?: string
    readingId?: string
  }>(event)

  if (!Array.isArray(body?.cards) || body.cards.length === 0 || !body.layout) {
    throw createError({ statusCode: 400, statusMessage: 'A spread and selected cards are required' })
  }

  const readingId = body.readingId === undefined ? crypto.randomUUID() : canonicalTelegramReadingId(body.readingId)
  if (!readingId) throw createError({ statusCode: 400, statusMessage: 'Invalid reading ID' })

  const config = useRuntimeConfig(event)
  const resilience = isResilienceBuild ? resilienceSettings() : undefined
  if (resilience && (user.id !== resilience.telegramId || readingId !== resilience.readingId
    || config.telegramManagedGenerationEnabled !== true)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const trace = resilience && resilienceTrace(readingId, 'generation')
  const database = useDatabase()
  const sql = trace ? await trace.database(database) : database
  const requestStartedAt = performance.now()

  function respond(outcome: NonNullable<Awaited<ReturnType<typeof getTelegramReadingOutcome>>>) {
    if (outcome.status === 'processing') setResponseStatus(event, 202)
    if (outcome.status === 'refunded') {
      throw createError({ statusCode: 502, statusMessage: 'Reading attempt was closed',
        data: { readingState: 'refunded', reason: outcome.reason, readingId } })
    }
    return outcome
  }

  let stored: Awaited<ReturnType<typeof getTelegramReadingOutcome>>
  try {
    await sql`UPDATE telegram_users SET last_activity_at = NOW() WHERE telegram_id = ${user.id}`
    stored = await getTelegramReadingOutcome(sql, user.id, readingId)
  } catch (error) {
    rethrowManagedReadingError(error)
  }
  if (stored) return respond(stored)

  if (config.telegramReadingStartsEnabled !== true) {
    throw createError({ statusCode: 503, statusMessage: 'New reading generation is paused' })
  }

  const selection = resolveReadingSelection(body.layout.id, body.cards)
  if (!selection) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid spread or card selection' })
  }

  if (config.telegramManagedGenerationEnabled === true) {
    let outcome: Awaited<ReturnType<typeof runTelegramReadingAttempt>>
    try {
      outcome = await runTelegramReadingAttempt(sql, user.id, readingId, (timeoutMs) =>
        resilience ? Promise.resolve('Синтетическая интерпретация для проверки восстановления.') :
          generateDeepSeekInterpretation(selection.cards, selection.layout,
            typeof body.question === 'string' ? body.question : 'Что означает этот расклад?', { timeoutMs }),
      resilience && trace ? resilienceStop(resilience.stage, trace.log) : undefined)
    } catch (error) {
      return rethrowManagedReadingError(error)
    }
    return respond(outcome)
  }

  try {
    await applyTelegramCredit(sql, user.id, -1, 'free_credit_spend', `spend:${user.id}:${readingId}`, readingId)
  } catch (error) {
    rethrowReadingConflict(error)
    if (error instanceof TelegramCreditBalanceError) {
      throw createError({
        statusCode: 409,
        statusMessage: 'No free readings remain',
        data: { readingState: 'insufficient_credit' },
      })
    }
    throw error
  }

  let databaseBeforeGenerationMs: number | null = null
  let finalizationStartedAt: number | null = null
  let finalizationCommittedMs: number | null = null
  let generationDurationMs: number | null = null

  let lockedResult: Awaited<ReturnType<typeof withTelegramReadingLock<TelegramReadingOutcome>>>
  try {
    lockedResult = await withTelegramReadingLock(sql, user.id, readingId, async (tx, lockSignal): Promise<TelegramReadingOutcome> => {
      if (await isTelegramReadingIdOwnedByAnotherUser(tx, user.id, readingId)) {
        await refundTelegramReadingInTransaction(tx, user.id, readingId)
        return { status: 'refunded', reason: 'id_conflict' }
      }

      const savedBeforeGeneration = await getCompletedTelegramReading(tx, user.id, readingId)
      if (savedBeforeGeneration) {
        return {
          status: 'completed',
          interpretation: savedBeforeGeneration,
          readingId,
          freeReadingsBalance: await getAvailableTelegramCreditBalance(tx, user.id),
        }
      }

      if (await isTelegramReadingCompensated(tx, user.id, readingId)) {
        return { status: 'refunded', reason: 'already_refunded' }
      }

      databaseBeforeGenerationMs = Math.round(performance.now() - requestStartedAt)
      let interpretation: string
      const generationStartedAt = performance.now()
      try {
        interpretation = await generateDeepSeekInterpretation(
          selection.cards,
          selection.layout,
          typeof body.question === 'string' ? body.question : 'Что означает этот расклад?',
          { timeoutMs: TELEGRAM_READING_AI_TIMEOUT_MS, signal: lockSignal },
        )
      } catch (error) {
        generationDurationMs = Math.round(performance.now() - generationStartedAt)
        const refundResult = await refundTelegramReadingInTransaction(tx, user.id, readingId)
        if (refundResult.completed) {
          const savedInterpretation = await getCompletedTelegramReading(tx, user.id, readingId)
          if (savedInterpretation) {
            return {
              status: 'completed',
              interpretation: savedInterpretation,
              readingId,
              freeReadingsBalance: await getAvailableTelegramCreditBalance(tx, user.id),
            }
          }
        }
        if (refundResult.refunded || await isTelegramReadingCompensated(tx, user.id, readingId)) {
          console.error('Telegram free reading generation failed; credit disposition recorded', {
            readingId,
            error: error instanceof Error ? error.message : String(error),
          })
          return { status: 'refunded', reason: 'generation_failed' }
        }
        throw error
      }
      generationDurationMs = Math.round(performance.now() - generationStartedAt)

      finalizationStartedAt = performance.now()
      try {
        await completeTelegramReadingInTransaction(tx, user.id, readingId, interpretation)
      } catch (error) {
        if (error instanceof TelegramReadingRefundedError) {
          return { status: 'refunded', reason: 'already_refunded' }
        }
        if (!(error instanceof TelegramReadingIdConflictError)) throw error

        await refundTelegramReadingInTransaction(tx, user.id, readingId)
        return { status: 'refunded', reason: 'id_conflict' }
      }

      const savedInterpretation = await getCompletedTelegramReading(tx, user.id, readingId)
      return {
        status: 'completed',
        interpretation: savedInterpretation ?? interpretation,
        readingId,
        freeReadingsBalance: await getAvailableTelegramCreditBalance(tx, user.id),
      }
    })
    if (finalizationStartedAt !== null) {
      finalizationCommittedMs = Math.round(performance.now() - finalizationStartedAt)
    }
  } catch (error) {
    rethrowReadingConflict(error)
    console.error('Telegram free reading processing failed', {
      readingId,
      databaseBeforeGenerationMs,
      generationDurationMs,
      totalDurationMs: Math.round(performance.now() - requestStartedAt),
    })
    throw error
  }

  if (!lockedResult.acquired) {
    setResponseStatus(event, 202)
    return { status: 'processing' as const, readingId, retryAfterMs: 1500 }
  }

  const outcome = lockedResult.value
  console.info('Telegram free reading timing', {
    readingId,
    databaseBeforeGenerationMs,
    generationDurationMs,
    resultPersistenceAndCommitMs: finalizationCommittedMs,
    totalDurationMs: Math.round(performance.now() - requestStartedAt),
    outcome: outcome.status,
  })

  if (outcome.status === 'refunded') {
    throw createError({
      statusCode: outcome.reason === 'id_conflict' ? 409 : 502,
      statusMessage: outcome.reason === 'id_conflict'
        ? 'Reading ID belongs to another Telegram user; this attempt was closed'
        : 'Failed to generate free reading; the attempt was closed',
      data: { readingState: 'refunded', reason: outcome.reason, readingId },
    })
  }

  return outcome
})
