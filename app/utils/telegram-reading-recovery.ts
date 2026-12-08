export interface TelegramReadingAttemptStorage {
  getItem: (key: string) => string | null
  setItem: (key: string, value: string) => void
}

export interface TelegramReadingResponse {
  status: string
  readingId?: string
  retryAfterMs?: number
}

export type ReadingCreditOutcome = 'credited' | 'reserved' | 'skipped_refunded' | 'package_refunded' | 'unconfirmed'

export function readingCreditMessage(outcome: ReadingCreditOutcome) {
  switch (outcome) {
    case 'credited': return 'Кредит снова доступен.'
    case 'reserved': return 'Кредит восстановлен в пакете, который ожидает возврата Stars. Пока он недоступен.'
    case 'skipped_refunded': return 'Кредит не начислен, поскольку исходный пакет уже возвращён.'
    case 'package_refunded': return 'Компенсация была зачислена в пакет, который затем вернули.'
    case 'unconfirmed': return 'Изменение доступного баланса пока не подтверждено.'
  }
}

function abortableDelay(duration: number, signal?: AbortSignal) {
  signal?.throwIfAborted()
  return new Promise<void>((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer)
      reject(signal?.reason)
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', abort)
      resolve()
    }, duration)
    signal?.addEventListener('abort', abort, { once: true })
  })
}

export class TelegramReadingStillProcessingError extends Error {
  constructor() {
    super('Telegram reading is still processing')
    this.name = 'TelegramReadingStillProcessingError'
  }
}

const recoveryDelaysMs = [1_000, 2_000, 4_000, 8_000, 12_000]

export function getOrCreateTelegramReadingId(
  storage: TelegramReadingAttemptStorage,
  createId: () => string,
) {
  const existingId = storage.getItem('telegramReadingId')
  if (existingId) return existingId

  const readingId = createId()
  storage.setItem('telegramReadingId', readingId)
  return readingId
}

export function getConfirmedTelegramReadingState(error: unknown) {
  if (!error || typeof error !== 'object') return null
  const data = (error as { data?: unknown }).data
  if (!data || typeof data !== 'object') return null

  const directState = (data as { readingState?: unknown }).readingState
  if (typeof directState === 'string') return directState
  const nestedData = (data as { data?: unknown }).data
  if (!nestedData || typeof nestedData !== 'object') return null
  const nestedState = (nestedData as { readingState?: unknown }).readingState
  return typeof nestedState === 'string' ? nestedState : null
}

export async function runWithTelegramStateRefreshOnError<T>(
  request: () => Promise<T>,
  refreshState: () => Promise<unknown>,
) {
  try {
    return await request()
  } catch (error) {
    try {
      await refreshState()
    } catch {
      // Preserve the original reading failure when state refresh also fails.
    }
    throw error
  }
}

function getHttpStatus(error: unknown) {
  if (!error || typeof error !== 'object') return null
  const details = error as { statusCode?: unknown; status?: unknown; response?: { status?: unknown } }
  const status = details.statusCode ?? details.status ?? details.response?.status
  return typeof status === 'number' ? status : null
}

function isRetryableRequestError(error: unknown) {
  const readingState = getConfirmedTelegramReadingState(error)
  if (readingState === 'refunded' || readingState === 'id_conflict') return false

  const status = getHttpStatus(error)
  return status === null || status === 0 || status >= 500
}

export async function requestTelegramReadingWithRecovery<T extends TelegramReadingResponse>(
  request: () => Promise<T>,
  options: {
    sleep?: (durationMs: number) => Promise<void>
    onProcessing?: () => void
    onRetry?: () => void
    signal?: AbortSignal
  } = {},
) {
  const sleep = options.sleep ?? ((durationMs) => abortableDelay(durationMs, options.signal))
  let retryIndex = 0

  while (true) {
    options.signal?.throwIfAborted()
    try {
      const response = await request()
      options.signal?.throwIfAborted()
      if (response.status !== 'processing') return response
      options.onProcessing?.()
      if (retryIndex >= recoveryDelaysMs.length) throw new TelegramReadingStillProcessingError()

      const serverDelay = Number.isFinite(response.retryAfterMs) ? response.retryAfterMs ?? 0 : 0
      if (serverDelay > recoveryDelaysMs.at(-1)!) throw new TelegramReadingStillProcessingError()
      const delay = Math.max(recoveryDelaysMs[retryIndex]!, serverDelay)
      await sleep(delay)
      retryIndex += 1
    } catch (error) {
      options.signal?.throwIfAborted()
      if (error instanceof TelegramReadingStillProcessingError || !isRetryableRequestError(error)) throw error
      options.onRetry?.()
      if (retryIndex >= recoveryDelaysMs.length) throw error
      await sleep(recoveryDelaysMs[retryIndex]!)
      retryIndex += 1
    }
  }
}
