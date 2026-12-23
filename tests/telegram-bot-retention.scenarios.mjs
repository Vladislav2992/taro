import assert from 'node:assert/strict'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { handleBotCommand, parseBotCommand } = await jiti.import('../server/utils/telegram-bot-commands.ts')
const { parseNotificationIntervals, runBotNotifications } = await jiti.import('../server/utils/telegram-bot-notifications.ts')
const { recordBotNotificationClick } = await jiti.import('../server/utils/telegram-bot-attribution.ts')
const { processTelegramWebhookUpdate } = await jiti.import('../server/utils/telegram-stars-webhook.ts')

export async function testBotRetention(sql, t) {
  const messages = []
  const appUrl = 'https://t.me/arcanum_test_bot/app'
  const request = async (url, init) => {
    if (url.endsWith('/answerCallbackQuery')) return Response.json({ ok: true, result: true })
    messages.push(JSON.parse(init.body))
    return Response.json({ ok: true, result: { message_id: messages.length } })
  }
  const options = { token: 'fixture-token', appUrl, channelUrl: 'https://t.me/arcanum_test_channel', request }
  const dispatch = async update => processTelegramWebhookUpdate(update, {
    bot: async (input) => {
      const command = parseBotCommand(input, '')
      if (command) await handleBotCommand(sql, command, options)
    },
  })
  const message = { chat: { type: 'private', id: 100 }, from: { id: 100, language_code: 'ru-RU' } }
  const command = (update_id, text) => dispatch({ update_id, message: { ...message, text } })
  const callback = (update_id, data) => dispatch({ update_id, callback_query: { id: String(update_id), message, data, from: message.from } })
  const run = (overrides = {}) => runBotNotifications(sql, {
    ...options, batchSize: 50, testIds: [], intervals: parseNotificationIntervals('3:3,14:7,30:14,90'), ...overrides,
  })
  const nextRun = () => sql`UPDATE telegram_bot_cron SET last_run_day = CURRENT_DATE - 1,
    last_run_at = now() - interval '1 day', retry_at = '-infinity'`

  await t.test('welcome is deduplicated, settings are explicit and /start preserves consent', async () => {
    await Promise.all([command(1, '/start'), command(1, '/start')])
    assert.equal(messages.length, 1)
    assert.match(messages[0].text, /Рады тебя видеть в Arcanum/)
    assert.equal(messages[0].reply_markup.inline_keyboard.length, 3)
    assert.equal((await sql`SELECT consent FROM telegram_bot_contacts WHERE telegram_id = '100'`)[0].consent, false)
    await command(2, '/settings')
    assert.equal(messages.at(-1).reply_markup.inline_keyboard[0][0].callback_data, 'arcanum:on')
    await callback(3, 'arcanum:on')
    await command(4, '/start')
    assert.equal((await sql`SELECT consent FROM telegram_bot_contacts WHERE telegram_id = '100'`)[0].consent, true)
    await command(5, '/stop')
    assert.equal((await sql`SELECT consent FROM telegram_bot_contacts WHERE telegram_id = '100'`)[0].consent, false)
    await callback(6, 'arcanum:on')
    const names = (await sql`SELECT DISTINCT name FROM telegram_bot_analytics`).map(event => event.name)
    for (const name of ['bot_started', 'bot_welcome_sent', 'bot_notifications_enabled', 'bot_notifications_disabled']) {
      assert.ok(names.includes(name))
    }
  })

  await t.test('inactive cohorts, consent, signed owner attribution and concurrent or repeated runs', async () => {
    await sql`UPDATE telegram_bot_contacts SET first_started_at = now() - interval '3 days' WHERE telegram_id = '100'`
    await sql`
      INSERT INTO telegram_bot_contacts (telegram_id, chat_id, first_started_at, consent, reachable, last_attempt_at)
      VALUES
        ('101', 101, now() - interval '2 days 23 hours', true, true, null),
        ('102', 102, now() - interval '14 days', true, true, now() - interval '6 days'),
        ('103', 103, now() - interval '14 days', true, true, now() - interval '7 days'),
        ('104', 104, now() - interval '30 days', true, true, now() - interval '13 days'),
        ('105', 105, now() - interval '30 days', true, true, now() - interval '14 days'),
        ('106', 106, now() - interval '90 days', true, true, null),
        ('107', 107, now() - interval '3 days', false, true, null),
        ('108', 108, now() - interval '3 days', true, false, null),
        ('109', 109, now() - interval '4 days', true, true, null)
    `
    await sql`INSERT INTO telegram_users (telegram_id, referral_code, last_activity_at)
      VALUES ('109', 'retention109', now()), ('110', 'retention110', now() - interval '7 days')`
    const before = messages.length
    const results = await Promise.all([run(), run()])
    assert.equal(results.filter(result => result.claimed).length, 1)
    assert.equal((await run()).claimed, false)
    const sent = messages.slice(before)
    assert.deepEqual(sent.map(body => String(body.chat_id)).sort(), ['100', '103', '105'])
    assert.ok(sent.every(body => body.disable_notification))
    const startParam = new URL(sent.find(body => String(body.chat_id) === '100').reply_markup.inline_keyboard[0][0].url)
      .searchParams.get('startapp')
    await recordBotNotificationClick(sql, '103', startParam)
    assert.equal((await sql`SELECT 1 FROM telegram_bot_analytics WHERE name = 'bot_notification_clicked'`).length, 0)
    await recordBotNotificationClick(sql, '100', startParam)
    await recordBotNotificationClick(sql, '100', startParam)
    assert.equal((await sql`SELECT 1 FROM telegram_bot_analytics WHERE name = 'bot_notification_clicked' AND telegram_id = '100'`).length, 1)

    await nextRun()
    await sql`UPDATE telegram_bot_contacts SET last_attempt_at = now() - interval '4 days' WHERE telegram_id = '100'`
    await sql`INSERT INTO telegram_users (telegram_id, referral_code, last_activity_at) VALUES ('100', 'retention100', now())`
    assert.equal((await run({ testIds: ['100'] })).attempted, 0)
    assert.equal((await sql`SELECT 1 FROM telegram_bot_notifications WHERE telegram_id = '100'`).length, 1)
  })

  await t.test('blocked, uncertain and rate-limited sends persist safe outcomes', async () => {
    const fixture = async (userId, handler) => {
      await nextRun()
      await sql`INSERT INTO telegram_bot_contacts (telegram_id, chat_id, first_started_at, consent, reachable)
        VALUES (${userId}, ${userId}, now() - interval '4 days', true, true)`
      return run({ testIds: [userId], request: handler })
    }
    assert.equal((await fixture('120', async () => Response.json({ ok: false, error_code: 403,
      description: 'Forbidden: bot was blocked by the user' }, { status: 403 }))).attempted, 1)
    assert.equal((await sql`SELECT reachable FROM telegram_bot_contacts WHERE telegram_id = '120'`)[0].reachable, false)
    await dispatch({ update_id: 7, my_chat_member: { chat: { id: 120, type: 'private' }, new_chat_member: { status: 'member' } } })
    assert.equal((await sql`SELECT reachable FROM telegram_bot_contacts WHERE telegram_id = '120'`)[0].reachable, true)
    assert.equal((await fixture('121', async () => { throw new Error('transport reset') })).attempted, 1)
    assert.equal((await sql`SELECT status FROM telegram_bot_notifications WHERE telegram_id = '121'`)[0].status, 'unknown')
    await nextRun()
    assert.equal((await run({ testIds: ['121'] })).attempted, 0)
    await fixture('122', async () => Response.json({ ok: false, error_code: 429, parameters: { retry_after: 180 } }, { status: 429 }))
    const [rateLimit] = await sql`SELECT retry_at > now() + interval '2 minutes' AS paused FROM telegram_bot_cron`
    assert.equal(rateLimit.paused, true)
  })

  await t.test('a withdrawal or Mini App visit after selection skips dispatch', async () => {
    await nextRun()
    await sql`
      INSERT INTO telegram_bot_contacts (telegram_id, chat_id, first_started_at, consent, reachable)
      SELECT id::text, id, now() - interval '4 days', true, true FROM generate_series(130, 132) id
    `
    const before = messages.length
    const result = await run({
      testIds: ['130', '131', '132'],
      request: async (url, init) => {
        const body = JSON.parse(init.body)
        assert.equal(String(body.chat_id), '130')
        await sql.begin(async (tx) => {
          await tx`SET LOCAL lock_timeout = '500ms'`
          await tx`UPDATE telegram_bot_contacts SET consent = false WHERE telegram_id IN ('130', '131')`
          await tx`INSERT INTO telegram_users (telegram_id, referral_code, last_activity_at) VALUES ('132', 'retention132', now())`
        })
        return request(url, init)
      },
    })
    assert.equal(result.attempted, 1)
    assert.equal(result.sent, 1)
    assert.equal(messages.length, before + 1)
    const skipped = await sql`SELECT status FROM telegram_bot_notifications WHERE telegram_id IN ('131', '132')`
    assert.deepEqual(skipped.map(notification => notification.status), ['skipped', 'skipped'])
  })

  await t.test('PT welcome hides the RU channel and dispatch reads the current account language', async () => {
    const send = (update_id, text) => dispatch({ update_id, message: {
      chat: { type: 'private', id: 501 }, from: { id: 501, language_code: 'pt-PT' }, text,
    } })
    await send(801, '/start')
    const welcome = messages.at(-1)
    assert.match(welcome.text, /Boas-vindas ao Arcanum/)
    assert.equal(welcome.reply_markup.inline_keyboard.length, 2)
    assert.equal(welcome.reply_markup.inline_keyboard[0][0].text, '✨ Fazer uma tiragem')
    await sql`INSERT INTO telegram_users (telegram_id, referral_code, locale, last_activity_at)
      VALUES ('501', 'br501', 'ru', now() - interval '5 days')`
    await send(802, '/settings')
    assert.match(messages.at(-1).text, /напоминать/)
    await sql`UPDATE telegram_users SET locale = 'pt-BR' WHERE telegram_id = '501'`
    await sql`UPDATE telegram_bot_contacts SET first_started_at = now() - interval '5 days', consent = true WHERE telegram_id = '501'`
    await nextRun()
    assert.equal((await run({ testIds: ['501'] })).sent, 1)
    assert.doesNotMatch(messages.at(-1).text, /[а-я]/i)
    const [event] = await sql`SELECT locale FROM telegram_bot_analytics WHERE name = 'bot_notification_sent' AND telegram_id = '501'`
    assert.equal(event.locale, 'pt-BR')
  })
}
