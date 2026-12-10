import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import * as h3 from 'h3'
import { createJiti } from 'jiti'
import postgres from 'postgres'

const databaseUrl = process.env.TEST_DATABASE_URL
const endpoint = '/api/telegram/stars/orders'
const history = `${endpoint}?view=history`
const token = 'stars-history-test-token'
const id = (n) => `4e3bf823-5ba9-492f-88ca-${String(n).padStart(12, '0')}`

function signedInitData(userId) {
  const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id: userId }) })
  const text = [...params].map(([key, value]) => `${key}=${value}`).join('\n')
  const key = createHmac('sha256', 'WebAppData').update(token).digest()
  params.set('hash', createHmac('sha256', key).update(text).digest('hex'))
  return params.toString()
}

test('Stars order history on PostgreSQL', { skip: !databaseUrl && 'Set TEST_DATABASE_URL to a local test database' }, async (t) => {
  const url = new URL(databaseUrl)
  assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) && /test/i.test(url.pathname))
  const schema = `stars_history_${randomUUID().replaceAll('-', '')}`
  const sql = postgres(databaseUrl, { max: 1, onnotice: () => {} })
  const globals = {
    createError: h3.createError,
    defineEventHandler: h3.defineEventHandler,
    getHeader: h3.getHeader,
    getQuery: h3.getQuery,
    getRouterParam: h3.getRouterParam,
    setResponseHeader: h3.setResponseHeader,
    useRuntimeConfig: () => ({ telegramBotToken: token, databaseUrl: url.toString() }),
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  let closeApi
  t.after(async () => {
    try {
      await closeApi?.()
      await sql`DROP SCHEMA IF EXISTS ${sql(schema)} CASCADE`
    } finally {
      await sql.end()
      for (const key of Object.keys(globals)) {
        if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
        else delete globalThis[key]
      }
    }
  })
  await sql`CREATE SCHEMA ${sql(schema)}`
  await sql`SET search_path TO ${sql(schema)}`
  for (const path of [
    'telegram-users.sql', 'migrations/20261009_telegram_referrals_credits.sql',
    'migrations/20261202_telegram_stars_credits.sql', 'migrations/20261205_telegram_stars_refunds.sql',
  ]) {
    await sql.unsafe(await readFile(new URL(`../server/database/${path}`, import.meta.url), 'utf8'))
  }
  url.searchParams.set('search_path', schema)
  url.searchParams.set('default_transaction_read_only', 'on')
  Object.assign(globalThis, globals)
  const jiti = createJiti(import.meta.url, { fsCache: false })
  const { useDatabase } = await jiti.import('../server/utils/database.ts')
  closeApi = () => useDatabase().end()
  const list = await jiti.import('../server/api/telegram/stars/orders.get.ts', { default: true })
  const detail = await jiti.import('../server/api/telegram/stars/orders/[id].get.ts', { default: true })
  const handle = h3.toWebHandler(h3.createApp().use(h3.createRouter().get(endpoint, list).get(`${endpoint}/:id`, detail)))
  const request = (path, userId) => handle(new Request(`http://localhost${path}`, {
    headers: userId ? { 'x-telegram-init-data': signedInitData(userId) } : {},
  }))
  const createdAt = '2025-01-01T12:00:00.000Z'
  await sql`INSERT INTO telegram_users (telegram_id, referral_code) VALUES ('101', 'alice'), ('202', 'bob')`
  async function order(n, { owner = '101', status = 'paid', elapsed = false } = {}) {
    const paid = ['paid', 'refunded', 'refund_pending'].includes(status)
    const approved = paid || status === 'checkout_approved'
    await sql`
      INSERT INTO telegram_stars_orders (order_id, telegram_id, request_key, package_id, credits, amount_xtr, status,
        created_at, expires_at, paid_at, refunded_at, pre_checkout_query_id, telegram_payment_charge_id, invoice_url)
      VALUES (${id(n)}, ${owner}, ${`request-${n}`}, 'medium', 4, 37, ${status}, ${createdAt}::timestamptz,
        ${elapsed ? sql`${createdAt}::timestamptz + interval '1 minute'` : sql`NOW() + interval '1 hour'`},
        ${paid ? createdAt : null}, ${status === 'refunded' ? createdAt : null},
        ${approved ? `checkout-${n}` : null}, ${paid ? `charge-${n}` : null}, 'https://t.me/$test')
    `
  }
  for (let n = 1; n <= 12; n++) await order(n, n === 6 ? { status: 'pending' } : {})
  await order(13, { status: 'checkout_approved' })
  await order(14, { status: 'refund_pending' })
  await order(15, { status: 'refunded' })
  await order(16, { status: 'expired' })
  await order(17, { status: 'pending', elapsed: true })
  await order(18, { owner: '202' })

  const denied = await request(history)
  assert.equal(denied.status, 401)
  assert.equal(denied.headers.get('cache-control'), 'private, no-store')
  assert.equal((await request(`${history}&cursor=invalid`, 101)).status, 400)
  assert.equal((await request(`${history}&cursor=${id(6)}&cursor=${id(7)}`, 101)).status, 400)
  const response = await request(`${history}&telegramId=202`, 101)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'private, no-store')
  const first = await response.json()
  assert.deepEqual(first.items.map((entry) => entry.orderId), Array.from({ length: 10 }, (_, n) => id(15 - n)))
  assert.deepEqual(first.items.slice(0, 3).map((entry) => entry.status), ['refunded', 'refund_pending', 'checkout_approved'])
  assert.deepEqual(first.items.at(-1), { orderId: id(6), credits: 4, amountXtr: 37, createdAt, status: 'pending' })
  assert.equal(first.nextCursor, id(6))
  await sql`UPDATE telegram_stars_orders SET expires_at = created_at + interval '1 minute' WHERE order_id = ${id(6)}`
  const second = await (await request(`${history}&cursor=${first.nextCursor}`, 101)).json()
  assert.deepEqual(second.items.map((entry) => entry.orderId), [5, 4, 3, 2, 1].map(id))
  assert.equal(second.nextCursor, null)
  assert.deepEqual(await (await request(`${history}&cursor=${id(18)}`, 101)).json(), { items: [], nextCursor: null })
  assert.deepEqual((await (await request(history, 202)).json()).items.map((entry) => entry.orderId), [id(18)])

  const checkout = await (await request(endpoint, 101)).json()
  assert.deepEqual(checkout.slice(0, 2).map((entry) => entry.orderId), [id(14), id(13)])
  assert.equal(checkout.find((entry) => entry.orderId === id(17)).status, 'expired')
  const existing = await (await request(`${endpoint}/${id(13)}`, 101)).json()
  assert.equal(existing.packageId, 'medium')
  assert.equal(existing.status, 'checkout_approved')
  assert.equal((await request(`${endpoint}/${id(18)}`, 101)).status, 404)
})
