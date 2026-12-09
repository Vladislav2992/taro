import postgres from 'postgres'
import { isResilienceBuild, logResilienceDatabaseRejection, verifyResilienceDatabase } from './vercel-resilience'

let client: ReturnType<typeof postgres> | undefined
let checkoutClient: ReturnType<typeof postgres> | undefined

function requireDatabaseUrl() {
  const { databaseUrl: configuredUrl } = useRuntimeConfig()
  const databaseUrl = configuredUrl || process.env.DATABASE_URL
  if (!databaseUrl) {
    if (isResilienceBuild) logResilienceDatabaseRejection(['MISSING_EFFECTIVE_DATABASE_URL'])
    throw createError({ statusCode: 503, statusMessage: 'Database is not configured' })
  }
  if (isResilienceBuild) verifyResilienceDatabase(databaseUrl)
  return databaseUrl
}

export function useDatabase() {
  const databaseUrl = requireDatabaseUrl()
  client ??= postgres(databaseUrl, {
    max: 5,
    idle_timeout: 20,
    connect_timeout: 10,
    prepare: false,
    ...(isResilienceBuild ? { ssl: 'verify-full' as const } : {}),
  })

  return client
}

export function createTelegramCheckoutDatabase(databaseUrl: string, ssl?: 'verify-full') {
  return postgres(databaseUrl, {
    max: 1,
    idle_timeout: 20,
    connect_timeout: 2,
    prepare: false,
    ...(ssl ? { ssl } : {}),
  })
}

export async function withTelegramCheckoutDatabase<T>(signal: AbortSignal, run: (sql: ReturnType<typeof postgres>) => Promise<T>) {
  signal.throwIfAborted()
  const databaseUrl = requireDatabaseUrl()
  checkoutClient ??= createTelegramCheckoutDatabase(databaseUrl, isResilienceBuild ? 'verify-full' : undefined)
  const active = checkoutClient
  let closing: Promise<void> | undefined
  const close = () => {
    // This pool is dedicated to one admitted checkout. Retire it on an ambiguous deadline.
    checkoutClient = undefined
    closing = active.end({ timeout: 0 }).catch(() => {})
  }
  signal.addEventListener('abort', close, { once: true })
  try {
    return await run(active)
  } finally {
    signal.removeEventListener('abort', close)
    await closing
  }
}
