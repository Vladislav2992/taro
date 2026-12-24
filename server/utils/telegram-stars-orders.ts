import { randomUUID } from 'node:crypto'
import { createError } from 'h3'
import type { Sql } from 'postgres'
import { starsHistoryPageSize, starsOrderIdPattern } from '../../shared/types/telegram-stars-history'
import type { StarsHistoryOrder, StarsHistoryPage } from '../../shared/types/telegram-stars-history'
import type { StarsInvoiceRequest } from './telegram-bot-api'
import { packageText, getStarsOrderTtlMinutes, getStarsPackageDetails, getStarsPackages } from './telegram-stars-packages'
import type { StarsCatalogConfig, StarsPackageId } from './telegram-stars-packages'

type StarsOrderStatus = 'pending' | 'checkout_approved' | 'paid' | 'expired' | 'refund_pending' | 'refunded'

interface StarsOrderRow {
  locale?: string
  order_id: string
  package_id: string
  credits: number
  amount_xtr: number
  currency: 'XTR'
  status: StarsOrderStatus
  invoice_url: string | null
  created_at: Date
  expires_at: Date
  paid_at: Date | null
  refunded_at: Date | null
  read_at: Date
}

function getOrderStatus(order: StarsOrderRow): StarsOrderStatus {
  return order.status === 'pending' && order.expires_at <= order.read_at ? 'expired' : order.status
}

function serializeOrder(order: StarsOrderRow) {
  const status = getOrderStatus(order)
  return {
    orderId: order.order_id,
    packageId: order.package_id,
    credits: order.credits,
    amountXtr: order.amount_xtr,
    currency: order.currency,
    status,
    invoiceUrl: status === 'pending' ? order.invoice_url : null,
    createdAt: order.created_at,
    expiresAt: order.expires_at,
    paidAt: order.paid_at,
    refundedAt: order.refunded_at,
  }
}

export function parseStarsOrderRequest(body: unknown) {
  if (typeof body !== 'object' || body === null || !('packageId' in body) || !('requestKey' in body)) {
    throw createError({ statusCode: 400, statusMessage: 'packageId and requestKey are required' })
  }
  const details = getStarsPackageDetails(body.packageId)
  if (!details) throw createError({ statusCode: 400, statusMessage: 'Unknown Telegram Stars package' })
  if (typeof body.requestKey !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(body.requestKey)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid Stars requestKey' })
  }
  return { packageId: details.packageId, requestKey: body.requestKey }
}

async function findOrderById(sql: Sql, telegramId: string, orderId: string) {
  const [order] = await sql<StarsOrderRow[]>`
    SELECT *, clock_timestamp() AS read_at FROM telegram_stars_orders
    WHERE telegram_id = ${telegramId} AND order_id = ${orderId}
  `
  if (!order) throw createError({ statusCode: 404, statusMessage: 'Telegram Stars order not found' })
  return order
}

export async function getStarsOrder(sql: Sql, telegramId: string, orderId: string | undefined) {
  if (!orderId || !starsOrderIdPattern.test(orderId)) {
    throw createError({ statusCode: 400, statusMessage: 'Invalid Stars order ID' })
  }
  return serializeOrder(await findOrderById(sql, telegramId, orderId))
}

export async function listStarsOrders(sql: Sql, telegramId: string) {
  const orders = await sql<StarsOrderRow[]>`
    SELECT *, clock_timestamp() AS read_at FROM telegram_stars_orders
    WHERE telegram_id = ${telegramId}
    ORDER BY (status IN ('checkout_approved', 'refund_pending')
      OR (status = 'pending' AND expires_at > clock_timestamp())) DESC, created_at DESC, order_id DESC
    LIMIT 25
  `
  return orders.map(serializeOrder)
}

export async function listStarsOrderHistory(sql: Sql, telegramId: string, cursor: string | undefined): Promise<StarsHistoryPage> {
  const rows = await sql<(Omit<StarsHistoryOrder, 'createdAt'> & { createdAt: Date })[]>`
    SELECT order_id AS "orderId", credits, amount_xtr AS "amountXtr", created_at AS "createdAt", status
    FROM telegram_stars_orders
    WHERE telegram_id = ${telegramId}
      AND status <> 'expired'
      AND (status <> 'pending' OR expires_at > statement_timestamp())
      ${cursor ? sql`
        AND (created_at, order_id) < (
          SELECT created_at, order_id FROM telegram_stars_orders
          WHERE telegram_id = ${telegramId} AND order_id = ${cursor}
        )
      ` : sql``}
    ORDER BY created_at DESC, order_id DESC
    LIMIT ${starsHistoryPageSize + 1}
  `
  const items = rows.slice(0, starsHistoryPageSize).map(({ createdAt, ...order }) => ({
    ...order, createdAt: createdAt.toISOString(),
  }))
  return { items, nextCursor: rows.length > items.length ? items.at(-1)!.orderId : null }
}

async function findOrderByRequest(sql: Sql, telegramId: string, requestKey: string) {
  const [order] = await sql<StarsOrderRow[]>`
    SELECT *, clock_timestamp() AS read_at, (SELECT locale FROM telegram_users u WHERE u.telegram_id = o.telegram_id) AS locale FROM telegram_stars_orders o
    WHERE telegram_id = ${telegramId} AND request_key = ${requestKey}
  `
  return order
}

export async function createStarsOrder(
  sql: Sql,
  telegramId: string,
  { packageId, requestKey }: { packageId: StarsPackageId; requestKey: string },
  config: StarsCatalogConfig,
  createInvoice: (invoice: StarsInvoiceRequest) => Promise<string>,
) {
  const details = getStarsPackageDetails(packageId)
  if (!details) throw createError({ statusCode: 400, statusMessage: 'Unknown Telegram Stars package' })
  let order = await findOrderByRequest(sql, telegramId, requestKey)
  if (!order) {
    const selected = getStarsPackages(config).find((entry) => entry.packageId === packageId)!
    const ttl = getStarsOrderTtlMinutes(config)
    await sql`
      INSERT INTO telegram_stars_orders
        (order_id, telegram_id, request_key, package_id, credits, amount_xtr, expires_at)
      SELECT ${randomUUID()}::uuid, telegram_id, ${requestKey}::text, ${packageId}::text,
        ${selected.credits}::int, ${selected.amountXtr}::int,
        NOW() + make_interval(mins => ${ttl}::int)
      FROM telegram_users WHERE telegram_id = ${telegramId}
      ON CONFLICT (telegram_id, request_key) DO NOTHING
    `
    order = await findOrderByRequest(sql, telegramId, requestKey)
    if (!order) throw createError({ statusCode: 409, statusMessage: 'Register your Telegram account before ordering' })
  }

  if (order.package_id !== packageId) {
    throw createError({ statusCode: 409, statusMessage: 'Stars requestKey already belongs to a different package' })
  }
  if (getOrderStatus(order) !== 'pending' || order.invoice_url) return serializeOrder(order)

  // The insert has committed. An ambiguous response can leave another external link with the same payload.
  const copy = packageText(details, order.locale)
  const link = await createInvoice({
    title: copy.title,
    description: copy.description,
    payload: order.order_id,
    currency: order.currency,
    provider_token: '',
    prices: [{ label: copy.title, amount: order.amount_xtr }],
  })
  // Keep the first persisted link. A changed state or elapsed TTL prevents storing a late link.
  await sql`
    UPDATE telegram_stars_orders SET invoice_url = ${link}
    WHERE telegram_id = ${telegramId} AND order_id = ${order.order_id}
      AND invoice_url IS NULL AND status = 'pending' AND expires_at > clock_timestamp()
  `
  return serializeOrder(await findOrderById(sql, telegramId, order.order_id))
}
