import { createHmac, timingSafeEqual } from 'node:crypto'
import type { H3Event } from 'h3'
import { isResilienceBuild } from './vercel-resilience'

const MAX_AUTH_AGE_SECONDS = 60 * 60
const MAX_FUTURE_SKEW_SECONDS = 60

export interface VerifiedTelegramUser {
  id: string
}

export function validateTelegramInitData(initData: string, botToken: string): VerifiedTelegramUser {
  if (!initData || initData.length > 16_384) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram initData' })
  }

  const params = new URLSearchParams(initData)
  const entries = [...params.entries()]
  if (entries.length === 0 || params.getAll('hash').length !== 1) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram initData' })
  }
  if (new Set(entries.map(([key]) => key)).size !== entries.length) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram initData' })
  }

  const suppliedHash = params.get('hash') ?? ''
  if (!/^[a-f0-9]{64}$/i.test(suppliedHash)) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram signature' })
  }

  const dataCheckString = entries
    .filter(([key]) => key !== 'hash')
    .sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
  const secretKey = createHmac('sha256', 'WebAppData').update(botToken).digest()
  const expectedHash = createHmac('sha256', secretKey).update(dataCheckString).digest()
  const receivedHash = Buffer.from(suppliedHash, 'hex')
  if (receivedHash.length !== expectedHash.length || !timingSafeEqual(receivedHash, expectedHash)) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram signature' })
  }

  const authDate = Number(params.get('auth_date'))
  const now = Math.floor(Date.now() / 1000)
  if (!Number.isInteger(authDate) || authDate > now + MAX_FUTURE_SKEW_SECONDS || now - authDate > MAX_AUTH_AGE_SECONDS) {
    throw createError({ statusCode: 401, statusMessage: 'Telegram authentication has expired' })
  }

  let telegramUser: { id?: number | string } | null = null
  try {
    telegramUser = JSON.parse(params.get('user') ?? 'null') as { id?: number | string } | null
  } catch {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram user data' })
  }

  const id = telegramUser?.id
  const normalizedId = String(id).replace(/^0+/, '')
  if (
    (typeof id !== 'number' && typeof id !== 'string')
    || (typeof id === 'number' && !Number.isSafeInteger(id))
    || !/^\d+$/.test(String(id))
    || !normalizedId
  ) {
    throw createError({ statusCode: 401, statusMessage: 'Invalid Telegram user data' })
  }

  return { id: normalizedId }
}

export function logTelegramAuthConfig(source: 'auth' | 'bot_token', runtimeToken: unknown) {
  const env = process.env
  if (!isResilienceBuild || env.VERCEL !== '1' || env.VERCEL_ENV !== 'preview') return

  const presence = (key: string) => ({
    present: Object.hasOwn(env, key),
    nonEmpty: Boolean(env[key]),
  })
  console.info('taro_resilience_telegram_auth_config', {
    source,
    NUXT_TELEGRAM_BOT_TOKEN: presence('NUXT_TELEGRAM_BOT_TOKEN'),
    TELEGRAM_BOT_TOKEN: presence('TELEGRAM_BOT_TOKEN'),
    NITRO_TELEGRAM_BOT_TOKEN: presence('NITRO_TELEGRAM_BOT_TOKEN'),
    runtimeConfigTelegramBotTokenNonEmpty: Boolean(runtimeToken),
    VERCEL_ENV: env.VERCEL_ENV,
    VERCEL_GIT_COMMIT_REF: env.VERCEL_GIT_COMMIT_REF ?? null,
    VERCEL_GIT_COMMIT_SHA: env.VERCEL_GIT_COMMIT_SHA ?? null,
    VERCEL_URL: env.VERCEL_URL ?? null,
    resilienceBuild: isResilienceBuild,
    TARO_RESILIENCE_BUILD: presence('TARO_RESILIENCE_BUILD'),
  })
}

export function getTelegramBotToken(event: H3Event): string {
  const config = useRuntimeConfig(event)
  logTelegramAuthConfig('bot_token', config.telegramBotToken)
  const botToken = config.telegramBotToken || process.env.TELEGRAM_BOT_TOKEN
  if (!botToken) {
    throw createError({ statusCode: 503, statusMessage: 'Telegram authentication is not configured' })
  }
  return botToken
}

export function requireTelegramUser(event: H3Event): VerifiedTelegramUser {
  const botToken = getTelegramBotToken(event)
  const initData = getHeader(event, 'x-telegram-init-data')
  if (!initData) {
    throw createError({ statusCode: 401, statusMessage: 'Telegram authentication required' })
  }

  return validateTelegramInitData(initData, botToken)
}
