import { getTelegramBotToken } from '../../../utils/telegram-auth'
import { useDatabase } from '../../../utils/database'
import { getTelegramStarBalance, getTelegramStarTransactions } from '../../../utils/telegram-bot-api'
import { requireStarsOperator } from '../../../utils/telegram-stars-operator'
import { readStarsTransactionPages, reconcileStars } from '../../../utils/telegram-stars-reconciliation'

export default defineEventHandler(async (event) => {
  const operator = requireStarsOperator(event)
  const body = await readBody<{ maxPages?: number; confirmation?: string }>(event)
  const maxPages = body?.maxPages ?? 3
  const apply = body?.confirmation === 'apply-confirmed-refunds'
  if (!Number.isSafeInteger(maxPages) || maxPages < 1 || maxPages > 10 || (body?.confirmation !== undefined && !apply)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid reconciliation options' })
  }
  const token = getTelegramBotToken(event)
  console.info('[stars operator]', { action: 'reconciliation_requested', operator, apply, maxPages })
  try {
    const [balance, ledger] = await Promise.all([
      getTelegramStarBalance(token).catch(() => null),
      readStarsTransactionPages((offset, limit) => getTelegramStarTransactions(token, offset, limit), maxPages),
    ])
    const report = await reconcileStars(useDatabase(), ledger, apply)
    console.info('[stars operator]', { action: 'reconciliation_finished', operator, apply, complete: report.complete,
      issues: report.issues.length, finalizedRefunds: report.finalizedRefunds })
    return { ...report, balance, dryRun: !apply }
  } catch {
    throw createError({ statusCode: 503, statusMessage: 'Stars reconciliation did not finish' })
  }
})
