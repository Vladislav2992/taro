import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url)
const { previewProbeTarget } = await jiti.import('../server/utils/preview-database-target.ts')
const { createTelegramCheckoutDatabase } = await jiti.import('../server/utils/database.ts')
const token = 'a'.repeat(64)
const authorization = `Bearer ${token}`
const identity = 'ep-probe.us-east-2.aws.neon.tech/taro_preview_mvp'
const url = 'postgresql://taro_preview_probe:fake@ep-probe-pooler.us-east-2.aws.neon.tech/taro_preview_mvp?sslmode=require'
const env = {
  VERCEL_ENV: 'preview',
  TARO_PREVIEW_PG_DIAGNOSTICS_ENABLED: 'true',
  TARO_PREVIEW_PG_DIAGNOSTICS_TOKEN: token,
  TEST_DATABASE_URL: url,
  TEST_DATABASE_ALLOWLIST: identity,
}

test('Preview probe is disabled outside Preview and without a private flag and secret', () => {
  for (const overrides of [
    { VERCEL_ENV: 'production' }, { VERCEL_ENV: 'development' }, { VERCEL_ENV: undefined },
    { TARO_PREVIEW_PG_DIAGNOSTICS_ENABLED: undefined }, { TARO_PREVIEW_PG_DIAGNOSTICS_TOKEN: 'short' },
  ]) assert.equal(previewProbeTarget({ ...env, ...overrides }, authorization, []).status, 404)
})

test('authorization is checked before looking up the fixture target', () => {
  assert.equal(previewProbeTarget({ ...env, TEST_DATABASE_URL: '' }, '', []).status, 401)
  assert.equal(previewProbeTarget(env, `Bearer ${'x'.repeat(64)}`, []).status, 401)
})

test('only an allowlisted, isolated Neon target is accepted', () => {
  assert.deepEqual(previewProbeTarget(env, authorization, []), { status: 200, url: url.split('?')[0] })
  assert.equal(previewProbeTarget(env, authorization, [`postgres://app:fake@${identity}`]).status, 503)
  assert.equal(previewProbeTarget({ ...env, TEST_DATABASE_ALLOWLIST: '' }, authorization, []).status, 503)
  for (const invalid of [
    url.replace('taro_preview_probe', 'owner'), url.replace('taro_preview_mvp', 'neondb'),
    url.replace('-pooler', ''), url.replace('us-east-2', 'us-east-1'), url.replace('require', 'disable'),
    `${url}&options=-csearch_path%3Dpublic`, `${url}&sslmode=require`,
  ]) assert.equal(previewProbeTarget({ ...env, TEST_DATABASE_URL: invalid }, authorization, []).status, 503)
})

test('the shared checkout factory keeps URL TLS settings for existing callers', async () => {
  const current = createTelegramCheckoutDatabase(url)
  const probe = createTelegramCheckoutDatabase(url.split('?')[0], 'verify-full')
  try {
    assert.equal(current.options.ssl, 'require')
    assert.equal(probe.options.ssl, 'verify-full')
    assert.equal(probe.options.connect_timeout, current.options.connect_timeout)
  } finally {
    await Promise.all([current.end(), probe.end()])
  }
})
