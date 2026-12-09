import { setTimeout as delay } from 'node:timers/promises'
import { createError } from 'h3'
import type { Sql, TransactionSql } from 'postgres'

declare const __TARO_RESILIENCE_BUILD__: boolean
export const isResilienceBuild = typeof __TARO_RESILIENCE_BUILD__ !== 'undefined' && __TARO_RESILIENCE_BUILD__
const stages = ['after_reserve_commit', 'before_save', 'after_success_commit'] as const
type Stage = typeof stages[number]
const waitMs = 55_000

export function resilienceSettings(env = process.env) {
  const stage = stages.find((stage) => stage === env.TARO_RESILIENCE_STAGE)
  const telegramId = env.TARO_RESILIENCE_TELEGRAM_ID ?? ''
  const readingId = env.TARO_RESILIENCE_READING_ID ?? ''
  if (env.VERCEL !== '1' || env.VERCEL_ENV !== 'preview' || env.TARO_RESILIENCE_ENABLED !== 'true'
    || !stage || !/^[1-9][0-9]{0,19}$/.test(telegramId)
    || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(readingId)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  return { stage, telegramId, readingId, scheduler: env.TARO_RESILIENCE_SCHEDULER === 'true' }
}

export function logResilienceDatabaseRejection(reasons: string[], env = process.env) {
  if (env.VERCEL === '1' && env.VERCEL_ENV === 'preview') {
    console.warn('taro_resilience_database_rejected', { reasons })
  }
}

export function verifyResilienceDatabase(databaseUrl: string, env = process.env) {
  resilienceSettings(env)
  const reasons: string[] = []
  let url: URL | undefined
  try {
    url = new URL(databaseUrl)
  } catch {
    reasons.push('INVALID_DATABASE_URL')
  }
  if (url) {
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) reasons.push('INVALID_PROTOCOL')
    if (!/^ep-[a-z0-9-]+-pooler\.(?:[a-z0-9-]+\.)?us-east-2\.aws\.neon\.tech$/.test(url.hostname)) {
      reasons.push(/^ep-[a-z0-9-]+-pooler\.(?:[a-z0-9-]+\.)?[a-z]{2}-[a-z]+-\d+\.[a-z0-9-]+\.neon\.tech$/.test(url.hostname)
        ? 'INVALID_NEON_REGION_OR_PROVIDER'
        : 'INVALID_POOLED_NEON_HOSTNAME')
    }
    if (!/^\/taro_resilience_[a-z0-9_]+$/.test(url.pathname)) reasons.push('INVALID_DATABASE_NAME')
    if (url.username !== 'taro_resilience') reasons.push('INVALID_DATABASE_ROLE')
    if (!url.password) reasons.push('MISSING_DATABASE_PASSWORD')
    if (url.hash) reasons.push('URL_FRAGMENT_PRESENT')
    if (url.port && url.port !== '5432') reasons.push('INVALID_DATABASE_PORT')
    if (url.search) reasons.push('URL_QUERY_PRESENT')
  }

  const allowed = env.TARO_RESILIENCE_DB_IDENTITY
  if (!allowed) {
    reasons.push('MISSING_TARO_RESILIENCE_DB_IDENTITY')
  } else if (url) {
    const host = url.hostname.replace(/-pooler(?=\.)/, '')
    if (host + url.pathname !== allowed) {
      const separator = allowed.indexOf('/')
      if (separator <= 0 || separator === allowed.length - 1 || allowed.indexOf('/', separator + 1) !== -1) {
        reasons.push('INVALID_TARO_RESILIENCE_DB_IDENTITY_FORMAT')
      } else {
        if (host !== allowed.slice(0, separator)) reasons.push('ALLOWLIST_HOSTNAME_MISMATCH')
        if (url.pathname !== allowed.slice(separator)) reasons.push('ALLOWLIST_DATABASE_MISMATCH')
      }
    }
  }
  if (!reasons.length) return
  logResilienceDatabaseRejection(reasons, env)
  throw createError({ statusCode: 503, statusMessage: 'Resilience database target rejected' })
}

export function resilienceTrace(readingId: string, source: 'generation' | 'user_recovery' | 'scheduled_recovery') {
  const log = (phase: string, data: Record<string, string | number | boolean> = {}) =>
    console.info('taro_vercel_resilience', { readingId, source, phase, ...data })
  async function timed<T>(phase: string, run: () => PromiseLike<T>) {
    const started = performance.now()
    try {
      const result = await run()
      log(phase, { ms: Math.round(performance.now() - started), ok: true })
      return result
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      log(phase, { ms: Math.round(performance.now() - started), ok: false,
        code: code && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN' })
      throw error
    }
  }
  const query = <T extends Sql | TransactionSql>(sql: T) => new Proxy(sql, {
    apply: (target, receiver, args) => timed('sql', () => Reflect.apply(target, receiver, args)),
  })
  return {
    log,
    async database(sql: Sql): Promise<Sql> {
      const connection = await timed('acquire', () => sql.reserve())
      connection.release()
      return new Proxy(query(sql), {
        get(target, property, receiver) {
          if (property !== 'begin') return Reflect.get(target, property, receiver)
          return (run: (tx: TransactionSql) => Promise<unknown>) => timed('transaction', () =>
            sql.begin((tx) => timed('transaction_body', () => run(query(tx)))))
        },
      })
    },
  }
}

export function resilienceStop(stage: Stage, log: ReturnType<typeof resilienceTrace>['log']) {
  return async (point: Stage) => {
    if (point !== stage) return
    log('stop_reached', { stage: point, waitMs })
    await delay(waitMs)
    log('platform_timeout_missing', { stage: point })
    // Fail closed if the deployed platform duration was misconfigured.
    throw createError({ statusCode: 503, statusMessage: 'Resilience platform timeout was not observed' })
  }
}
