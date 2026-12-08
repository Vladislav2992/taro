import assert from 'node:assert/strict'
import test from 'node:test'
import { createServer } from 'node:http'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { generateDeepSeekInterpretation } = await jiti.import('../server/utils/deepseek.ts')
const { findLayout } = await jiti.import('../shared/data/layout-catalog.ts')

test('OpenRouter generation submits one bounded POST and refuses redirects', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(options.method, 'POST')
    assert.equal(options.redirect, 'error')
    assert.ok(options.signal instanceof AbortSignal)
    return new Response('', { status: 307 })
  })
  const layout = findLayout('three_cards')
  assert.ok(layout)
  await assert.rejects(generateDeepSeekInterpretation([{ id: 0, name: 'Test fixture' }],
    layout, 'mock question', { timeoutMs: 105_000 }), /307/)
  assert.equal(fetch.mock.callCount(), 1)
})

test('native Node fetch cannot replay the AI request on HTTP 421', async (t) => {
  let requests = 0
  const server = createServer(async (request, response) => {
    requests++
    for await (const chunk of request) assert.ok(chunk.length > 0)
    response.writeHead(421).end()
  })
  await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject))
  t.after(() => new Promise((resolve) => server.close(resolve)))
  const nativeFetch = globalThis.fetch
  const { port } = server.address()
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    const headers = new Headers(options.headers)
    headers.delete('Authorization')
    return nativeFetch(`http://127.0.0.1:${port}/mock-openrouter`, { ...options, headers })
  })
  await assert.rejects(generateDeepSeekInterpretation([{ id: 0, name: 'Test fixture' }],
    findLayout('three_cards'), 'mock question', { timeoutMs: 5_000 }), /421/)
  assert.equal(requests, 1)
})
