import { timingSafeEqual } from 'node:crypto'
import { createError, getHeader, setResponseHeader } from 'h3'
import type { H3Event } from 'h3'

export function requireStarsOperator(event: H3Event) {
  setResponseHeader(event, 'Cache-Control', 'private, no-store')
  const config = useRuntimeConfig(event)
  const token = config.starsOperatorToken
  const label = config.starsOperatorLabel
  if (!/^[A-Za-z0-9_-]{43,128}$/.test(token) || !/^[A-Za-z0-9_-]{1,48}$/.test(label)) {
    throw createError({ statusCode: 404, statusMessage: 'Not found' })
  }
  const supplied = getHeader(event, 'authorization') ?? ''
  const expected = Buffer.from(`Bearer ${token}`)
  const actual = Buffer.from(supplied)
  if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) {
    throw createError({ statusCode: 401, statusMessage: 'Operator authorization required' })
  }
  return label
}
