import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import postgres from 'postgres'
import { createJiti } from 'jiti'

const modes = [
  { name: 'A', warm: false, loaded: false },
  { name: 'B', warm: true, loaded: false },
  { name: 'C', warm: false, loaded: true },
  { name: 'D', warm: true, loaded: true },
]
const profiles = [
  { name: 'diagnostic', connectTimeout: 15 },
  { name: 'production', connectTimeout: 2 },
]
const metrics = ['warmupMs', 'connectionMs', 'beginMs', 'schemaMs', 'sqlMs', 'commitMs', 'checkoutMs', 'releaseMs', 'totalMs']
const elapsed = (start) => Math.round(performance.now() - start)

function connectionMetadata(databaseUrl, sql) {
  const host = new URL(databaseUrl).hostname
  const neon = /^ep-[a-z0-9-]+\.(?:[a-z0-9-]+\.)+neon\.tech$/i.test(host)
  const region = host.match(/\.((?:[a-z]{2}-[a-z]+-\d|[a-z]+[0-9]+))\.(?:aws|azure|gcp)\.neon\.tech$/i)?.[1]
  const ssl = sql.options.ssl
  return {
    endpoint: neon ? (host.split('.')[0].endsWith('-pooler') ? 'neon-pooled' : 'neon-direct') : 'unknown',
    neonRegionLabel: neon ? region ?? 'unknown' : 'unknown',
    ssl: ['require', 'prefer', 'allow', 'verify-full', 'verify-ca', 'true', true, false].includes(ssl) ? ssl : 'other',
  }
}

function errorCode(error) {
  if (typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code)) return error.code
  if (error?.statusCode === 503 || error?.name === 'TimeoutError') return 'CHECKOUT_DEADLINE'
  return 'UNKNOWN'
}

async function withReadingLoad(databaseUrl, run, log) {
  const shared = postgres(databaseUrl, { max: 5, idle_timeout: 20, connect_timeout: 10, prepare: false })
  let release
  const hold = new Promise((resolve) => { release = resolve })
  const ready = []
  const preparing = performance.now()
  const readers = Array.from({ length: 5 }, () => {
    let connected
    ready.push(new Promise((resolve) => { connected = resolve }))
    return shared.begin(async (tx) => {
      await tx`SELECT 1`
      connected()
      await hold
    })
  })
  const done = Promise.all(readers)
  let failure
  try {
    await Promise.race([Promise.all(ready), done])
    log({ event: 'load-ready', readingTransactions: 5, setupMs: elapsed(preparing) })
    await run()
  } catch (error) {
    failure = error
  } finally {
    const started = performance.now()
    release()
    const watchdog = setTimeout(() => { void shared.end({ timeout: 0 }).catch(() => {}) }, 30_000)
    let settled
    try {
      settled = await Promise.allSettled(readers)
    } finally {
      clearTimeout(watchdog)
      await shared.end({ timeout: 5 })
    }
    log({ event: 'load-released', releaseMs: elapsed(started) })
    failure ??= settled.find(({ status }) => status === 'rejected')?.reason
  }
  if (failure) throw Object.assign(new Error('Simulated reading load failed'), { code: errorCode(failure) })
}

async function sample(databaseUrl, schema, trial, approve, runWithBudget) {
  const sampleStarted = performance.now()
  const { mode, profile, orderId, repeat } = trial
  const sql = postgres(databaseUrl, { max: 1, idle_timeout: 20, connect_timeout: profile.connectTimeout, prepare: false })
  const result = { mode: mode.name, profile: profile.name, repeat, ok: false }
  let stage = 'warmup'
  let operation
  let stageStarted = performance.now()
  let deadlineExceeded = false
  const enter = (name) => {
    stage = name
    stageStarted = performance.now()
    return stageStarted
  }
  const acquire = async () => {
    const connection = await sql.reserve()
    connection.release()
  }
  try {
    if (mode.warm) {
      const start = enter('warmup')
      await acquire()
      result.warmupMs = elapsed(start)
    }
    const checkoutStart = performance.now()
    const run = (signal) => {
      operation = (async () => {
        const close = () => {
          deadlineExceeded = true
          void sql.end({ timeout: 0 }).catch(() => {})
        }
        signal.addEventListener('abort', close, { once: true })
        try {
          signal.throwIfAborted()
          const connectionStart = enter('connection')
          await acquire()
          result.connectionMs = elapsed(connectionStart)
          signal.throwIfAborted()
          return await approve({
            begin: async (work) => {
              const began = enter('begin')
              let committed
              const approved = await sql.begin(async (tx) => {
                result.beginMs = elapsed(began)
                signal.throwIfAborted()
                const schemaStart = enter('schema')
                await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
                result.schemaMs = elapsed(schemaStart)
                const sqlStart = enter('checkout-sql')
                const decision = await work(tx)
                result.sqlMs = elapsed(sqlStart)
                committed = enter('commit')
                return decision
              })
              result.commitMs = elapsed(committed)
              return approved
            },
          }, { orderId, id: `latency:${orderId}`, telegramId: '16161', currency: 'XTR', amount: 1 }, signal)
        } finally {
          signal.removeEventListener('abort', close)
        }
      })()
      return operation
    }
    try {
      const approved = profile.name === 'production'
        ? await runWithBudget(run)
        : await run(AbortSignal.timeout(20_000))
      result.ok = approved === true
      if (!result.ok) result.code = 'UNEXPECTED_DECLINE'
    } finally {
      result.checkoutMs = elapsed(checkoutStart)
    }
  } catch (error) {
    result.stage = stage
    result.code = deadlineExceeded ? 'CHECKOUT_DEADLINE' : errorCode(error)
    result.failedStageMs = elapsed(stageStarted)
  } finally {
    const releasing = performance.now()
    await sql.end({ timeout: 5 })
    await operation?.catch(() => {})
    result.releaseMs = elapsed(releasing)
    result.totalMs = elapsed(sampleStarted)
  }
  return result
}

function statistics(samples) {
  const sorted = samples.toSorted((a, b) => a - b)
  if (!sorted.length) return null
  const middle = Math.floor(sorted.length / 2)
  return {
    min: sorted[0],
    median: sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2,
    max: sorted.at(-1),
    mean: Math.round(sorted.reduce((sum, ms) => sum + ms, 0) / sorted.length),
  }
}

export async function measureTelegramCheckoutLatency(db, databaseUrl, schema, t, closeFixturePools) {
  const repeats = Number(process.env.TARO_CHECKOUT_LATENCY_REPEATS ?? '5')
  assert.ok(Number.isInteger(repeats) && repeats >= 1 && repeats <= 30, 'Set TARO_CHECKOUT_LATENCY_REPEATS to an integer from 1 to 30')
  const log = (event) => t.diagnostic(JSON.stringify(event))
  const configProbe = postgres(databaseUrl, { max: 1, prepare: false })
  try {
    log({ event: 'configuration', ...connectionMetadata(databaseUrl, configProbe), repeats })
  } finally {
    await configProbe.end({ timeout: 0 })
  }
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { approveTelegramStarsCheckout, runTelegramCheckoutWithBudget } = await jiti.import('../server/utils/telegram-stars-checkout.ts')
  const trials = Array.from({ length: repeats }, (_, index) => modes.flatMap((mode) =>
    profiles.map((profile) => ({ mode, profile, repeat: index + 1, orderId: randomUUID() })))).flat()

  const prep = performance.now()
  await db`INSERT INTO telegram_users (telegram_id, referral_code, free_readings_balance) VALUES ('16161', 'latency-fixture', 0)`
  await db`
    INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr, expires_at)
    SELECT ids.value::uuid, '16161', ids.value, 'single', 1, 1, NOW() + interval '1 hour'
    FROM jsonb_array_elements_text(${JSON.stringify(trials.map(({ orderId }) => orderId))}::text::jsonb) AS ids(value)
  `
  await closeFixturePools()
  log({ event: 'fixtures-ready', setupMs: elapsed(prep) })

  const results = []
  for (let repeat = 1; repeat <= repeats; repeat++) {
    for (const loaded of (repeat % 2 ? [false, true] : [true, false])) {
      const group = trials.filter((trial) => trial.repeat === repeat && trial.mode.loaded === loaded)
      if (repeat % 2 === 0) group.reverse()
      const run = async () => {
        for (const trial of group) {
          const result = await sample(databaseUrl, schema, trial, approveTelegramStarsCheckout, runTelegramCheckoutWithBudget)
          results.push(result)
          log({ event: 'sample', ...result })
        }
      }
      if (loaded) {
        const previous = results.length
        try {
          await withReadingLoad(databaseUrl, run, log)
        } catch (error) {
          const code = errorCode(error)
          results.length = previous
          log({ event: 'load-failed', repeat, code })
          for (const trial of group) {
            results.push({ repeat, mode: trial.mode.name, profile: trial.profile.name, ok: false, stage: 'reading-load', code })
          }
        }
      } else {
        await run()
      }
    }
  }

  for (const profile of profiles) {
    const summary = {}
    for (const mode of modes) {
      const group = results.filter((result) => result.mode === mode.name && result.profile === profile.name)
      const successful = group.filter(({ ok }) => ok)
      const errors = Object.create(null)
      for (const failure of group.filter(({ ok }) => !ok)) errors[failure.code] = (errors[failure.code] ?? 0) + 1
      const successfulMs = Object.fromEntries(metrics.map((metric) => [metric,
        statistics(successful.map((result) => result[metric]).filter(Number.isFinite))]))
      summary[mode.name] = successfulMs
      log({ event: 'summary', mode: mode.name, profile: profile.name, successes: successful.length,
        failures: group.length - successful.length, errors,
        successfulMs,
      })
    }
    const delta = (left, right, metric) => {
      const first = summary[left][metric]?.median
      const second = summary[right][metric]?.median
      return Number.isFinite(first) && Number.isFinite(second) ? first - second : null
    }
    log({ event: 'median-deltas-ms', profile: profile.name,
      coldConnectionLoadedMinusFree: delta('C', 'A', 'connectionMs'),
      warmAcquisitionLoadedMinusFree: delta('D', 'B', 'connectionMs'),
      checkoutColdMinusWarmFree: delta('A', 'B', 'checkoutMs'),
      checkoutColdMinusWarmLoaded: delta('C', 'D', 'checkoutMs'),
    })
  }
  const verifier = postgres(databaseUrl, { max: 1, prepare: false, connect_timeout: 10 })
  try {
    const [state] = await verifier.begin(async (tx) => {
      await tx.unsafe(`SET LOCAL search_path TO "${schema}"`)
      return tx`
        SELECT free_readings_balance,
          (SELECT COUNT(*)::int FROM telegram_credit_transactions WHERE telegram_id = '16161') AS credit_operations,
          (SELECT COALESCE(SUM(remaining_credits), 0)::int FROM telegram_stars_orders WHERE telegram_id = '16161') AS remaining
        FROM telegram_users WHERE telegram_id = '16161'
      `
    })
    assert.deepEqual(state, { free_readings_balance: 0, credit_operations: 0, remaining: 0 })
  } finally {
    await verifier.end({ timeout: 5 })
  }
}
