import assert from 'node:assert/strict'
import test from 'node:test'
import { readFile } from 'node:fs/promises'
import { createJiti } from 'jiti'
import { createApp, toWebHandler } from 'h3'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { chooseNotification, notificationAudience, parseNotificationIntervals } = await jiti.import('../server/utils/telegram-bot-notifications.ts')
const { parseBotCommand } = await jiti.import('../server/utils/telegram-bot-commands.ts')
const { sendBotMessage } = await jiti.import('../server/utils/telegram-bot-retention-api.ts')
const library = JSON.parse(await readFile(new URL('../server/utils/telegram-bot-notification-templates.json', import.meta.url)))

test('30 distinct local templates rotate across categories and cycles', () => {
  assert.equal(library.length, 30)
  assert.equal(new Set(library.map(item => item.id)).size, 30)
  assert.ok(library.every(item => item.enabled && item.locale === 'ru' && [...item.text].length <= 140 && item.buttonText))
  const history = []
  for (let i = 0; i < 30; i++) {
    const { template, cycle } = chooseNotification(history)
    assert.equal(cycle, 1)
    assert.ok(!history.some(entry => entry.template_id === template.id))
    if (library.some(item => item.category !== history[0]?.category && !history.some(entry => entry.template_id === item.id))) {
      assert.notEqual(template.category, history[0]?.category)
    }
    history.unshift({ template_id: template.id, category: template.category, cycle })
  }
  const next = chooseNotification(history)
  assert.equal(next.cycle, 2)
  assert.notEqual(next.template.id, history[0].template_id)
  assert.equal(chooseNotification([], library.map(item => ({ ...item, enabled: false }))), null)
})

test('bot commands accept only the owner of a private chat', () => {
  const message = { chat: { type: 'private', id: 15 }, from: { id: 15 }, text: '/start@ArcanumBot ref_test' }
  assert.equal(parseBotCommand({ update_id: 400, message }, 'arcanumbot').kind, 'start')
  assert.equal(parseBotCommand({ update_id: 400, message }, 'anotherbot'), undefined)
  assert.equal(parseBotCommand({ update_id: 400, message: { ...message, chat: { type: 'group', id: 15 } } }, 'ArcanumBot'), undefined)
  assert.equal(parseBotCommand({ update_id: 400, callback_query: { id: '1', data: 'arcanum:on', from: { id: 99 }, message } }, 'ArcanumBot'), undefined)
})

test('notification configuration fails closed outside production without a test allowlist', () => {
  assert.equal(notificationAudience(false, 'production', '1'), null)
  assert.equal(notificationAudience(true, 'preview', ''), null)
  assert.equal(notificationAudience(true, undefined, ''), null)
  assert.equal(notificationAudience(true, 'production', '1,invalid'), null)
  assert.deepEqual(notificationAudience(true, 'preview', '1, 2'), ['1', '2'])
  assert.deepEqual(notificationAudience(true, 'production', ''), [])
  assert.deepEqual(parseNotificationIntervals('3:3,14:7,30:14,90'),
    { min: 3, first: 3, middle: 14, second: 7, late: 30, third: 14, max: 90 })
  assert.equal(parseNotificationIntervals('3:3,30:7,14:14,90'), null)
})

test('cron requires the exact configured bearer and checks flag before database access', async (t) => {
  const old = process.env.CRON_SECRET
  t.after(() => {
    if (old === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = old
    delete globalThis.useRuntimeConfig
  })
  delete process.env.CRON_SECRET
  globalThis.useRuntimeConfig = () => ({ botNotificationsEnabled: false, botNotificationTestIds: '' })
  const handler = await jiti.import('../server/api/internal/bot/notifications.get.ts', { default: true })
  const app = toWebHandler(createApp().use(handler))
  const call = authorization => app(new Request('https://example.invalid/api/internal/bot/notifications',
    { headers: authorization ? { authorization } : {} }))
  assert.equal((await call()).status, 503)
  process.env.CRON_SECRET = 'fixture-secret'
  assert.equal((await call()).status, 401)
  assert.equal((await call('Bearer fixture-secrex')).status, 401)
  assert.deepEqual(await (await call('Bearer fixture-secret')).json(), { enabled: false })
})

test('sendMessage distinguishes confirmed blocking, rate limits and uncertain delivery', async () => {
  const deliver = request => sendBotMessage('fixture-token', '15', 'test', [], true, request)
  assert.deepEqual(await deliver(async () => Response.json({ ok: false, error_code: 403,
    description: 'Forbidden: bot was blocked by the user' }, { status: 403 })),
  { status: 'failed', code: 'blocked', blocked: true })
  assert.deepEqual(await deliver(async () => Response.json({ ok: false, error_code: 429,
    parameters: { retry_after: 120 } }, { status: 429 })), { status: 'failed', code: 'rate_limit', retryAfter: 120 })
  let requests = 0
  assert.deepEqual(await deliver(async () => {
    requests++
    throw new Error('simulated connection reset')
  }), { status: 'unknown', code: 'transport' })
  assert.equal(requests, 1)
})
