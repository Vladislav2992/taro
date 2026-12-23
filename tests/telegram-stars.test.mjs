import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { createError } from 'h3'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { getStarsPackages, getStarsOrderTtlMinutes } = await jiti.import('../server/utils/telegram-stars-packages.ts')
const { createTelegramInvoiceLink } = await jiti.import('../server/utils/telegram-bot-api.ts')
const { createStarsOrder, parseStarsOrderRequest } = await jiti.import('../server/utils/telegram-stars-orders.ts')
const config = {
  telegramBotToken: 'fixture-token',
  starsPriceSingle: '1',
  starsPriceMedium: 1,
  starsPriceLarge: '1',
  starsOrderTtlMinutes: 30,
}
const invoice = {
  title: 'Test package',
  description: 'A purchase of credits.',
  payload: '807e354e-e35f-41a6-b7a2-f399f9ed1ef5',
  provider_token: '',
  currency: 'XTR',
  prices: [{ label: 'Credits', amount: 1 }],
}

test('Stars catalog validates explicit prices and serves three stable packages', () => {
  const packages = getStarsPackages(config)
  assert.deepEqual(packages.map(({ packageId, credits, amountXtr, currency }) => [packageId, credits, amountXtr, currency]), [
    ['single', 1, 1, 'XTR'], ['medium', 3, 1, 'XTR'], ['large', 10, 1, 'XTR'],
  ])
  for (const entry of packages) {
    assert.ok(entry.title.length > 0 && entry.title.length <= 32)
    assert.ok(entry.description.length > 0 && entry.description.length <= 255)
    assert.equal('priceKey' in entry, false)
  }
  for (const value of [undefined, '', -1, 0, 2.5, '2.5', '1e3', true, Infinity, 2_147_483_648]) {
    assert.throws(() => getStarsPackages({ ...config, starsPriceLarge: value }), { statusCode: 503 })
  }
  assert.equal(getStarsOrderTtlMinutes(config), 30)
  assert.throws(() => getStarsOrderTtlMinutes({ ...config, starsOrderTtlMinutes: 0 }), { statusCode: 503 })
})

test('order input accepts only the package and scoped idempotency key as authoritative data', () => {
  assert.deepEqual(parseStarsOrderRequest({
    packageId: 'medium', requestKey: 'checkout-1', amountXtr: 0, currency: 'USD', credits: 500, telegramId: '123',
  }), { packageId: 'medium', requestKey: 'checkout-1' })
  for (const input of [null, { packageId: 'invalid', requestKey: 'a' }, { packageId: 'single', requestKey: ' ' },
    { packageId: 'single', requestKey: 'x'.repeat(129) }]) {
    assert.throws(() => parseStarsOrderRequest(input), { statusCode: 400 })
  }
})

test('createInvoiceLink posts exactly the Stars request using a bounded fetch', async () => {
  const link = 'https://t.me/$fixture'
  const result = await createTelegramInvoiceLink(config.telegramBotToken, invoice, async (url, options) => {
    assert.equal(url, 'https://api.telegram.org/botfixture-token/createInvoiceLink')
    assert.equal(options.method, 'POST')
    assert.equal(options.headers['Content-Type'], 'application/json')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    assert.deepEqual(JSON.parse(options.body), invoice)
    return Response.json({ ok: true, result: link })
  })
  assert.equal(result, link)
})

test('createInvoiceLink sanitizes Telegram and transport errors', async (t) => {
  for (const request of [
    async () => Response.json({ ok: true, result: 'https://t.me/$fixture' }, { status: 500 }),
    async () => Response.json({ ok: false, description: config.telegramBotToken }),
    async () => Response.json({ ok: true, result: 'https://t.me.example.invalid/$fixture' }),
    async () => new Response('invalid json'),
    async () => { throw new Error(`Request containing ${config.telegramBotToken} failed`) },
  ]) {
    await assert.rejects(createTelegramInvoiceLink(config.telegramBotToken, invoice, request), (error) => {
      assert.equal(error.statusCode, 502)
      assert.doesNotMatch(error.message, /fixture-token/)
      assert.doesNotMatch(JSON.stringify(error.cause), /fixture-token/)
      return true
    })
  }
  t.mock.method(AbortSignal, 'timeout', (ms) => {
    assert.equal(ms, 8_000)
    return AbortSignal.abort()
  })
  await assert.rejects(createTelegramInvoiceLink(config.telegramBotToken, invoice, async (_url, { signal }) => {
    signal.throwIfAborted()
  }), { statusCode: 504 })
})

test('order creation persists a snapshot before Telegram and reuses it on retry', async () => {
  let row
  let invoiceCalls = 0
  const sql = async (strings, ...values) => {
    const statement = strings.join('?')
    if (statement.includes('INSERT INTO telegram_stars_orders')) {
      assert.equal(row, undefined)
      const [order_id, key, package_id, credits, amount_xtr, ttl, user] = values
      assert.deepEqual([user, key, ttl], ['123', 'retry-key', 30])
      const created_at = new Date()
      row = { order_id, package_id, credits, amount_xtr, created_at, read_at: created_at,
        expires_at: new Date(created_at.getTime() + ttl * 60_000),
        paid_at: null, refunded_at: null, status: 'pending', currency: 'XTR', invoice_url: null }
      return []
    }
    if (statement.includes('UPDATE telegram_stars_orders SET invoice_url')) {
      assert.deepEqual(values.slice(1), ['123', row.order_id])
      row.invoice_url = values[0]
      return []
    }
    assert.match(statement, /SELECT .* FROM telegram_stars_orders/)
    assert.equal(values[0], '123')
    return row ? [{ ...row, locale: 'pt-BR' }] : []
  }
  const gateway = async (request) => {
    assert.equal(request.title, '3 créditos')
    assert.equal(request.description, 'Para explorar outras perspectivas')
    assert.equal(request.prices[0].label, request.title)
    assert.equal(request.payload, row.order_id)
    assert.equal(request.prices[0].amount, 1)
    if (++invoiceCalls === 1) throw new Error('ambiguous response')
    return 'https://t.me/$recovered'
  }
  const input = { packageId: 'medium', requestKey: 'retry-key' }
  await assert.rejects(createStarsOrder(sql, '123', input, config, gateway), /ambiguous response/)
  assert.equal(row.invoice_url, null)
  const order = await createStarsOrder(sql, '123', input, { ...config, starsPriceMedium: 390 }, gateway)
  assert.equal(order.invoiceUrl, 'https://t.me/$recovered')
  assert.equal(order.credits, 3)
  assert.equal(order.amountXtr, 1)
  assert.deepEqual(await createStarsOrder(sql, '123', input, config, gateway), order)
  await assert.rejects(createStarsOrder(sql, '123', { ...input, packageId: 'large' }, config, gateway), { statusCode: 409 })
  row.read_at = row.expires_at
  const expired = await createStarsOrder(sql, '123', input, config, gateway)
  assert.equal(expired.status, 'expired')
  assert.equal(expired.invoiceUrl, null)
  assert.equal(invoiceCalls, 2)
})

test('all Stars handlers require verified Telegram initData before touching orders', async (t) => {
  const globals = {
    createError,
    defineEventHandler: (handler) => handler,
    useRuntimeConfig: () => config,
    getHeader: (event) => event.initData,
    setResponseHeader: () => {},
  }
  const original = Object.fromEntries(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]))
  Object.assign(globalThis, globals)
  t.after(() => {
    for (const [name, descriptor] of Object.entries(original)) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor)
      else delete globalThis[name]
    }
  })
  const handlers = await Promise.all(['packages.get', 'orders.get', 'orders.post', 'orders/[id].get'].map((file) =>
    jiti.import(`../server/api/telegram/stars/${file}.ts`, { default: true })))
  for (const handler of handlers) {
    for (const initData of [undefined, 'user=forged']) {
      await assert.rejects(async () => handler({ initData }), { statusCode: 401 })
    }
  }

  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1_000)), user: '{"id":123}' })
  const data = [...params].map(([key, value]) => `${key}=${value}`).join('\n')
  const key = createHmac('sha256', 'WebAppData').update(config.telegramBotToken).digest()
  params.set('hash', createHmac('sha256', key).update(data).digest('hex'))
  assert.deepEqual(await handlers[0]({ initData: params.toString() }), getStarsPackages(config))
})
