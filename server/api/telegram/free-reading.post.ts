import type { ICard, ICardLayout } from '~~/shared/types'
import { generateDeepSeekInterpretation } from '../../utils/deepseek'
import { useDatabase } from '../../utils/database'
import { requireTelegramUser } from '../../utils/telegram-auth'
import {
  applyTelegramCredit,
  completeTelegramReadingInTransaction,
  getCompletedTelegramReading,
  hasTelegramCreditOperation,
  isTelegramReadingIdOwnedByAnotherUser,
  refundTelegramReadingInTransaction,
  TelegramCreditBalanceError,
  TelegramReadingIdConflictError,
  TelegramReadingRefundedError,
  withTelegramReadingLock,
} from '../../utils/telegram-credits'

type TelegramReadingOutcome =
  | { status: 'completed'; interpretation: string; readingId: string; freeReadingsBalance: number }
  | { status: 'refunded'; reason: 'generation_failed' | 'id_conflict' | 'already_refunded' }

const TELEGRAM_READING_GENERATION_TIMEOUT_MS = 105_000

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

  const sql = useDatabase()
  const requestStartedAt = performance.now()
  await sql`UPDATE telegram_users SET last_activity_at = NOW() WHERE telegram_id = ${user.id}`
  const readingId = typeof body.readingId === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(body.readingId)
    ? body.readingId
    : crypto.randomUUID()

  if (await isTelegramReadingIdOwnedByAnotherUser(sql, user.id, readingId)) {
    throw createError({
      statusCode: 409,
      statusMessage: 'Reading ID belongs to another Telegram user',
      data: { readingState: 'id_conflict' },
    })
  }

  const completedInterpretation = await getCompletedTelegramReading(sql, user.id, readingId)
  if (completedInterpretation) {
    const [balance] = await sql<{ free_readings_balance: number }[]>`
      SELECT free_readings_balance FROM telegram_users WHERE telegram_id = ${user.id}
    `
    return {
      status: 'completed' as const,
      interpretation: completedInterpretation,
      readingId,
      freeReadingsBalance: balance?.free_readings_balance ?? 0,
    }
  }

  try {
    await applyTelegramCredit(sql, user.id, -1, 'free_credit_spend', `spend:${user.id}:${readingId}`, readingId)
  } catch (error) {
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
        const [balance] = await tx<{ free_readings_balance: number }[]>`
          SELECT free_readings_balance FROM telegram_users WHERE telegram_id = ${user.id}
        `
        return {
          status: 'completed',
          interpretation: savedBeforeGeneration,
          readingId,
          freeReadingsBalance: balance?.free_readings_balance ?? 0,
        }
      }

      if (await hasTelegramCreditOperation(tx, `refund:${user.id}:${readingId}`)) {
        return { status: 'refunded', reason: 'already_refunded' }
      }

      databaseBeforeGenerationMs = Math.round(performance.now() - requestStartedAt)
      let interpretation: string
      const generationStartedAt = performance.now()
      try {
        interpretation = await generateDeepSeekInterpretation(
          body.cards!,
          body.layout!,
          typeof body.question === 'string' ? body.question : 'Что означает этот расклад?',
          { timeoutMs: TELEGRAM_READING_GENERATION_TIMEOUT_MS, signal: lockSignal },
        )
      } catch (error) {
        generationDurationMs = Math.round(performance.now() - generationStartedAt)
        const refundResult = await refundTelegramReadingInTransaction(tx, user.id, readingId)
        if (refundResult.completed) {
          const savedInterpretation = await getCompletedTelegramReading(tx, user.id, readingId)
          const [balance] = await tx<{ free_readings_balance: number }[]>`
            SELECT free_readings_balance FROM telegram_users WHERE telegram_id = ${user.id}
          `
          if (savedInterpretation) {
            return {
              status: 'completed',
              interpretation: savedInterpretation,
              readingId,
              freeReadingsBalance: balance?.free_readings_balance ?? 0,
            }
          }
        }
        if (refundResult.refunded || await hasTelegramCreditOperation(tx, `refund:${user.id}:${readingId}`)) {
          console.error('Telegram free reading generation failed; credit refund committed', {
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
      const [balance] = await tx<{ free_readings_balance: number }[]>`
        SELECT free_readings_balance FROM telegram_users WHERE telegram_id = ${user.id}
      `
      return {
        status: 'completed',
        interpretation: savedInterpretation ?? interpretation,
        readingId,
        freeReadingsBalance: balance?.free_readings_balance ?? 0,
      }
    })
    if (finalizationStartedAt !== null) {
      finalizationCommittedMs = Math.round(performance.now() - finalizationStartedAt)
    }
  } catch (error) {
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
        ? 'Reading ID belongs to another Telegram user; this attempt was refunded'
        : 'Failed to generate free reading; the credit was refunded',
      data: { readingState: 'refunded', reason: outcome.reason, readingId },
    })
  }

  return outcome
})
