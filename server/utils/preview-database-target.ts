import { timingSafeEqual } from 'node:crypto'

function databaseIdentity(url: URL) {
  return `${url.hostname.replace(/-pooler(?=\.)/, '')}/${decodeURIComponent(url.pathname.slice(1))}`
}

export function previewProbeTarget(env: NodeJS.ProcessEnv, authorization: string, applicationUrls: unknown[]) {
  const secret = env.TARO_PREVIEW_PG_DIAGNOSTICS_TOKEN ?? ''
  if (env.VERCEL_ENV !== 'preview' || env.TARO_PREVIEW_PG_DIAGNOSTICS_ENABLED !== 'true'
    || !/^[A-Za-z0-9_-]{43,128}$/.test(secret)) return { status: 404 } as const
  const expected = Buffer.from(`Bearer ${secret}`)
  const supplied = Buffer.from(authorization)
  if (expected.length !== supplied.length || !timingSafeEqual(expected, supplied)) return { status: 401 } as const

  try {
    const url = new URL(env.TEST_DATABASE_URL ?? '')
    const mode = url.searchParams.get('sslmode')
    if (!['postgres:', 'postgresql:'].includes(url.protocol)
      || !/^ep-[a-z0-9-]+-pooler\.(?:[a-z0-9-]+\.)?us-east-2\.aws\.neon\.tech$/.test(url.hostname)
      || !/^\/taro_preview_[a-z0-9_]+$/.test(url.pathname) || (url.port && url.port !== '5432')
      || url.username !== 'taro_preview_probe' || !url.password || url.hash
      || !['require', 'verify-full'].includes(mode ?? '') || [...url.searchParams].length !== 1) return { status: 503 } as const
    const identity = databaseIdentity(url)
    const allowed = (env.TEST_DATABASE_ALLOWLIST ?? '').split(',').map((entry) => entry.trim())
    if (!allowed.includes(identity)) return { status: 503 } as const
    for (const candidate of applicationUrls) {
      if (typeof candidate === 'string' && candidate && databaseIdentity(new URL(candidate)) === identity) {
        return { status: 503 } as const
      }
    }
    url.searchParams.delete('sslmode') // The probe enforces certificate validation on both clients.
    return { status: 200, url: url.href } as const
  } catch {
    return { status: 503 } as const
  }
}
