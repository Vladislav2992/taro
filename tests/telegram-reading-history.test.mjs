import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import * as h3 from 'h3'
import { createJiti } from 'jiti'
import postgres from 'postgres'

const databaseUrl = process.env.TEST_DATABASE_URL
const token = 'reading-history-test-token'
const endpoint = '/api/telegram/readings'
const id = (n) => `f5c5520f-e9a2-4ae8-a873-${String(n).padStart(12, '0')}`

function signedInitData(userId, language_code) {
  const params = new URLSearchParams({
    auth_date: String(Math.floor(Date.now() / 1000)),
    user: JSON.stringify({ id: userId, language_code }),
  })
  const message = [...params].map(([key, value]) => `${key}=${value}`).join('\n')
  const key = createHmac('sha256', 'WebAppData').update(token).digest()
  params.set('hash', createHmac('sha256', key).update(message).digest('hex'))
  return params.toString()
}

test('reading history endpoints on PostgreSQL', { skip: !databaseUrl && 'Set TEST_DATABASE_URL to a local test database' }, async (t) => {
  const url = new URL(databaseUrl)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && /test/i.test(url.pathname),
    'Use a loopback PostgreSQL database with test in its name')
  const schema = `reading_history_${randomUUID().replaceAll('-', '')}`
  const sql = postgres(databaseUrl, { max: 1 })
  t.after(async () => {
    try {
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
    } finally {
      await sql.end()
    }
  })
  await sql`CREATE SCHEMA ${sql(schema)}`
  await sql`SET search_path TO ${sql(schema)}`
  for (const path of [
    'telegram-users.sql',
    'migrations/20261009_telegram_referrals_credits.sql',
    'migrations/20261202_telegram_stars_credits.sql',
    'migrations/20261205_telegram_stars_refunds.sql',
    'migrations/20261207_telegram_reading_generation.sql',
    'migrations/20261207_telegram_reading_terminal_guard.sql',
    'migrations/20261207_telegram_reading_transition_and_recovery.sql',
    'migrations/20261212_telegram_bot_retention.sql',
    'migrations/20261223_locale.sql',
    'migrations/20261224_reading_debit_locale.sql',
  ]) {
    await sql.unsafe(await readFile(new URL(`../server/database/${path}`, import.meta.url), 'utf8'))
  }

  url.searchParams.set('search_path', schema)
  let managed = true
  const globals = {
    createError: h3.createError,
    defineEventHandler: h3.defineEventHandler,
    getHeader: h3.getHeader,
    getQuery: h3.getQuery,
    getRouterParam: h3.getRouterParam,
    readBody: h3.readBody,
    setResponseHeader: h3.setResponseHeader,
    setResponseStatus: h3.setResponseStatus,
    useRuntimeConfig: () => ({
      telegramBotToken: token,
      databaseUrl: url.toString(),
      telegramReadingStartsEnabled: true,
      telegramManagedGenerationEnabled: managed,
    }),
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  Object.assign(globalThis, globals)
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { useDatabase } = await jiti.import('../server/utils/database.ts')
  t.after(async () => {
    try {
      await useDatabase().end()
    } finally {
      for (const key of Object.keys(globals)) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
        else delete globalThis[key]
      }
    }
  })
  const list = await jiti.import('../server/api/telegram/readings/index.get.ts', { default: true })
  const detail = await jiti.import('../server/api/telegram/readings/[readingId].get.ts', { default: true })
  const generate = await jiti.import('../server/api/telegram/free-reading.post.ts', { default: true })
  const generationEndpoint = '/api/telegram/free-reading'
  const router = h3.createRouter().get(endpoint, list).get(`${endpoint}/:readingId`, detail)
    .post(generationEndpoint, generate)
    .post('/auth', await jiti.import('../server/api/auth/telegram.post.ts', { default: true }))
    .post('/recover/:readingId', await jiti.import('../server/api/telegram/readings/[readingId]/recover.post.ts', { default: true }))
    .post('/locale', await jiti.import('../server/api/telegram/locale.post.ts', { default: true }))
  const app = h3.createApp().use(router)
  const handle = h3.toWebHandler(app)
  function request(path, initData, body) {
    const headers = new Headers(initData ? { 'x-telegram-init-data': initData } : {})
    if (body) headers.set('content-type', 'application/json')
    return handle(new Request(`http://localhost${path}`, body
      ? { method: 'POST', headers, body: JSON.stringify(body) }
      : { headers }))
  }
  const alice = signedInitData(101)
  const bob = signedInitData(202)
  const createdAt = '2026-10-10T12:00:00.000Z'
  const interpretation = 'Сохранённая интерпретация. '.repeat(20)

  await sql`INSERT INTO telegram_users (telegram_id, referral_code)
    VALUES ('101', 'alice'), ('202', 'bob'), ('303', 'empty')`
  for (let n = 1; n <= 12; n++) {
    await sql`INSERT INTO telegram_readings (reading_id, telegram_id, created_at, interpretation, generation_state, finalized_at)
      VALUES (${id(n)}, '101', ${createdAt}, ${interpretation}, ${n === 1 ? null : 'completed'},
        ${n === 1 ? null : createdAt})`
  }
  await sql`INSERT INTO telegram_readings (reading_id, telegram_id, interpretation) VALUES
    (${id(20)}, '202', 'Интерпретация другого пользователя'), (${id(21)}, '101', NULL), (${id(22)}, '101', '   ')`
  await sql`INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, generation_owner, lease_expires_at)
    VALUES (${id(23)}, '101', 'processing', ${randomUUID()}, NOW())`
  await sql`INSERT INTO telegram_readings (reading_id, telegram_id, generation_state, failure_reason, finalized_at)
    VALUES (${id(24)}, '101', 'failed', 'generation_failed', NOW())`
  const metadataMigration = await readFile(new URL(
    '../server/database/migrations/20261210_telegram_reading_metadata.sql', import.meta.url), 'utf8')
  await sql.unsafe(metadataMigration)
  await assert.rejects(sql`UPDATE telegram_readings SET spread_name = 'Изменено' WHERE reading_id = ${id(2)}`, { code: '23514' })

  await t.test('requires a valid signature and validates the UUID and cursor', async () => {
    for (const [path, auth, status] of [
      [endpoint, undefined, 401],
      [`${endpoint}/${id(1)}`, bob.replace('202', '101'), 401],
      [`${endpoint}/invalid`, alice, 400],
      [`${endpoint}?cursor=invalid`, alice, 400],
      [`${endpoint}?cursor=`, alice, 400],
      [`${endpoint}?cursor=${id(1)}&cursor=${id(2)}`, alice, 400],
    ]) {
      const response = await request(path, auth)
      assert.equal(response.status, status)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
    }
  })

  await t.test('lists ten items per page in stable order, scoped to the signed owner', async () => {
    const response = await request(`${endpoint}?telegramId=202`, alice)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('cache-control'), 'private, no-store')
    const first = await response.json()
    assert.deepEqual(first.items, Array.from({ length: 10 }, (_, index) => ({
      readingId: id(12 - index), createdAt, spreadId: null, spreadName: null,
    })))
    assert.equal(first.nextCursor, id(3))
    await sql`INSERT INTO telegram_readings (reading_id, telegram_id, interpretation) VALUES (${id(25)}, '101', 'Новый расклад')`
    const second = await (await request(`${endpoint}?cursor=${first.nextCursor}`, alice)).json()
    assert.deepEqual(second.items.map((item) => item.readingId), [id(2), id(1)])
    assert.equal(second.nextCursor, null)

    const empty = { items: [], nextCursor: null }
    assert.deepEqual(await (await request(`${endpoint}?cursor=${id(20)}`, alice)).json(), empty)
    assert.deepEqual(await (await request(endpoint, signedInitData(303))).json(), empty)
    const other = await (await request(endpoint, bob)).json()
    assert.deepEqual(other.items.map((item) => item.readingId), [id(20)])
  })

  await t.test('returns the full interpretation for an owned result and 404 for everything else', async () => {
    for (const ownId of [id(1), id(2)]) {
      const response = await request(`${endpoint}/${ownId.toUpperCase()}`, alice)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
      assert.deepEqual(await response.json(), { readingId: ownId, createdAt, spreadId: null, spreadName: null, cards: null, interpretation })
    }
    for (const missing of [20, 21, 22, 23, 24, 30]) {
      const response = await request(`${endpoint}/${id(missing)}?telegramId=202`, alice)
      assert.equal(response.status, 404)
      assert.equal(response.headers.get('cache-control'), 'private, no-store')
    }
    assert.equal((await request(`${endpoint}/${id(1)}`, bob)).status, 404)
  })

  await t.test('existing user with NULL locale adopts Telegram pt-br over Russian browser only once', async () => {
    await sql`UPDATE telegram_users SET locale = NULL, free_readings_balance = 1 WHERE telegram_id = '303'`
    const login = async language => (await request('/auth', null, {
      initData: signedInitData(303, language), browser: 'ru',
    })).json()
    const first = await login('pt-br')
    assert.equal(first.locale, 'pt-BR')
    assert.equal(first.freeReadingsBalance, 1)
    assert.equal((await login('ru')).locale, 'pt-BR')
  })

  await t.test('snapshots canonical metadata in managed and legacy writes without replacing it on retry', async (t) => {
    await sql`UPDATE telegram_users SET free_readings_balance = 3 WHERE telegram_id = '101'`
    const expected = {
      spreadId: 'three_cards',
      spreadName: 'Три карты',
      cards: [
        { cardId: 2, position: 1, positionLabel: 'Прошлое', isReversed: true },
        { cardId: 0, position: 2, positionLabel: 'Настоящее', isReversed: false },
        { cardId: 1, position: 3, positionLabel: 'Будущее', isReversed: null },
      ],
    }
    const body = {
      readingId: id(31),
      layout: { id: expected.spreadId, name: 'Подмена названия', positions: [{ label: 'Подмена позиции' }] },
      cards: [{ id: 2, isReversed: true, name: 'Подмена карты' }, { id: 0, isReversed: false }, { id: 1 }],
    }
    const changed = { ...body, cards: [...body.cards].reverse() }
    let duringGeneration
    let activeRetry
    const model = t.mock.method(globalThis, 'fetch', async () => {
      const readingId = managed ? id(31) : id(32)
      const [row] = await sql`SELECT generation_state, spread_id AS "spreadId", spread_name AS "spreadName", cards
        FROM telegram_readings WHERE reading_id = ${readingId}`
      duringGeneration = row
      if (managed && model.mock.callCount() === 1) activeRetry = await request(generationEndpoint, alice, changed)
      return Response.json({ choices: [{ message: { content: 'Тестовая интерпретация' } }] })
    })
    for (const invalid of [
      { ...body, layout: { id: 'not-in-catalog' } },
      { ...body, cards: [{ id: 999 }, ...body.cards.slice(1)] },
    ]) {
      assert.equal((await request(generationEndpoint, alice, invalid)).status, 400)
    }
    assert.equal(model.mock.callCount(), 0)

    for (const readingId of [id(31), id(32)]) {
      managed = readingId === id(31)
      assert.equal((await request(generationEndpoint, alice, { ...body, readingId })).status, 200)
      if (managed) {
        assert.deepEqual(duringGeneration, { generation_state: 'processing', ...expected })
        assert.equal(activeRetry.status, 202)
      } else {
        assert.equal(duringGeneration, undefined)
      }
      assert.equal((await request(generationEndpoint, alice, { ...changed, readingId })).status, 200)
      const { createdAt: savedAt, ...detail } = await (await request(`${endpoint}/${readingId}`, alice)).json()
      assert.ok(Date.parse(savedAt) > 0)
      assert.deepEqual(detail, { readingId, interpretation: 'Тестовая интерпретация', ...expected })
      assert.equal((await request(`${endpoint}/${readingId}`, bob)).status, 404)
    }
    assert.equal(model.mock.callCount(), 2)
    const { items } = await (await request(endpoint, alice)).json()
    assert.deepEqual(items.filter((item) => [id(31), id(32)].includes(item.readingId)).map((item) => ({
      spreadName: item.spreadName, spreadId: item.spreadId,
    })), Array(2).fill({ spreadName: expected.spreadName, spreadId: expected.spreadId }))
    const [user] = await sql`SELECT free_readings_balance FROM telegram_users WHERE telegram_id = '101'`
    assert.equal(user.free_readings_balance, 1)

    const br = signedInitData(505, 'pt')
    const login = async initData => (await request('/auth', null, { initData, browser: 'ru' })).json()
    assert.equal((await login(signedInitData(101, 'pt'))).locale, 'ru')
    assert.equal((await login(br)).locale, 'pt-BR')
    assert.equal((await request('/locale', br, { locale: 'en' })).status, 400)
    managed = true
    const attempt = { ...body, readingId: id(51) }
    let payload
    model.mock.mockImplementation(async (_, options) => {
      payload = await new Response(options.body).json()
      return Response.json({ choices: [{ message: { content: 'Uma nova perspectiva.' } }] })
    })
    assert.equal((await request(generationEndpoint, br, attempt)).status, 200)
    assert.match(payload.messages[0].content, /бразильском португальском/)
    assert.match(payload.messages[1].content, /A Sacerdotisa/)
    assert.match(payload.messages[1].content, /Passado/)
    assert.equal((await request('/locale', br, { locale: 'ru' })).status, 200)
    const profile = await login(br)
    assert.equal(profile.locale, 'ru')
    assert.equal(profile.freeReadingsBalance, 0)
    const replay = await (await request(generationEndpoint, br, attempt)).json()
    assert.equal(replay.interpretation, 'Uma nova perspectiva.')
    assert.equal(model.mock.callCount(), 3)
    const [saved] = await sql`SELECT locale, spread_name FROM telegram_readings WHERE reading_id = ${id(51)}`
    assert.equal(saved.locale, 'pt-BR')
    assert.equal(saved.spread_name, 'Três cartas')
  })

  for (const [mode, n] of [['managed', 61], ['legacy', 62], ['legacy after interrupted debit', 63]]) {
    await t.test(mode + ' keeps the original locale through profile changes, recovery and retry', async (t) => {
      managed = mode === 'managed'
      const uid = 600 + n
      const auth = signedInitData(uid, 'pt')
      const readingId = id(n)
      const body = { readingId, layout: { id: 'three_cards' }, cards: [{ id: 0 }, { id: 1 }, { id: 2 }] }
      const recover = async () => (await request('/recover/' + readingId, auth, {})).json()
      const change = () => request('/locale', auth, { locale: 'ru' })
      const login = await request('/auth', null, { initData: auth, browser: 'ru' })
      assert.equal((await login.json()).locale, 'pt-BR')
      const interrupted = n === 63
      if (interrupted) {
        const { applyTelegramCredit } = await jiti.import('../server/utils/telegram-credits.ts')
        await applyTelegramCredit(sql, String(uid), -1, 'free_credit_spend', `spend:${uid}:${readingId}`, readingId)
        assert.equal((await recover()).status, 'legacy_pending')
        assert.equal((await change()).status, 200)
      }
      let payload, active, retry, changed
      const model = t.mock.method(globalThis, 'fetch', async (_, options) => {
        payload = await new Response(options.body).json()
        if (!interrupted) changed = (await change()).status
        active = (await recover()).status
        if (managed) retry = (await request(generationEndpoint, auth, body)).status
        return Response.json({ choices: [{ message: { content: 'Uma resposta.' } }] })
      })
      const first = await request(generationEndpoint, auth, body)
      assert.equal(first.status, 200)
      if (!interrupted) assert.equal(changed, 200)
      assert.equal(active, managed ? 'processing' : 'legacy_pending')
      if (managed) assert.equal(retry, 202)
      assert.match(payload.messages[0].content, /бразильском португальском/)
      const prompt = JSON.parse(payload.messages[1].content)
      assert.equal(prompt.spread, 'Três cartas')
      assert.equal(prompt.cards[0].name, 'O Louco')
      assert.equal(prompt.cards[0].position, 'Passado')
      assert.equal((await recover()).interpretation, 'Uma resposta.')
      const replay = await (await request(generationEndpoint, auth, body)).json()
      assert.equal(replay.interpretation, 'Uma resposta.')
      assert.equal(replay.freeReadingsBalance, 0)
      assert.equal(model.mock.callCount(), 1)
      const [saved] = await sql`SELECT locale, spread_name FROM telegram_readings WHERE reading_id = ${readingId}`
      assert.equal(saved.locale, 'pt-BR')
      assert.equal(saved.spread_name, 'Três cartas')
    })
  }
})
