import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { createError } from 'h3'
import { createJiti } from 'jiti'

const { validateTelegramInitData } = await createJiti(import.meta.url).import('../server/utils/telegram-auth.ts')
const token = 'local-test-bot-token'

function sign(fields) {
  const entries = Object.entries(fields).sort(([a], [b]) => a.localeCompare(b))
  const message = entries.map(([key, value]) => `${key}=${value}`).join('\n')
  const secret = createHmac('sha256', 'WebAppData').update(token).digest()
  const hash = createHmac('sha256', secret).update(message).digest('hex')
  return new URLSearchParams([...entries, ['hash', hash]]).toString()
}

test('Telegram initData verifies the signature, freshness and unambiguous owner', (t) => {
  t.mock.method(Date, 'now', () => 1_800_000_000_000)
  t.mock.method(globalThis, 'fetch', () => assert.fail('Auth validation must be local'))
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'createError')
  globalThis.createError = createError
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'createError', previous)
    else delete globalThis.createError
  })
  const fields = { auth_date: '1800000000', user: '{"id":12345}' }
  const valid = sign(fields)
  assert.deepEqual(validateTelegramInitData(valid, token), { id: '12345' })
  for (const data of [
    valid + '&user=%7B%22id%22%3A9%7D',
    valid.replace('12345', '12346'),
    sign({ ...fields, auth_date: '1799996399' }),
    sign({ ...fields, auth_date: '1800000061' }),
    sign({ ...fields, user: '{"id":0}' }),
  ]) assert.throws(() => validateTelegramInitData(data, token), { statusCode: 401 })
  assert.throws(() => validateTelegramInitData(valid, 'wrong-bot'), { statusCode: 401 })
})
