import ru from '../shared/data/ui.ru.json' with { type: 'json' }
import assert from 'node:assert/strict'
import test from 'node:test'
import { computed, nextTick, ref, shallowRef, watch } from 'vue'
import { createJiti } from 'jiti'

const jiti = createJiti(import.meta.url, { fsCache: false })
const { prepareTelegramReading, saveTelegramReadingDraft, readTelegramReadingDraft } =
  await jiti.import('../app/utils/telegram-reading-draft.ts')
const { useTelegramResultReading } = await jiti.import('../app/composables/useTelegramResultReading.ts')
const { requestTelegramReadingWithRecovery, readingCreditMessage } = await jiti.import('../app/utils/telegram-reading-recovery.ts')

const selection = { layout: { id: 'three_cards' }, cards: [{ id: 0 }, { id: 1 }, { id: 2 }] }
const completed = { status: 'completed', interpretation: 'saved text', freeReadingsBalance: 2 }
const failed = { status: 'failed', freeReadingsBalance: 0, creditOutcome: 'reserved' }
const flush = () => new Promise((resolve) => setImmediate(resolve))

test('first start, reload, terminal retry, stale response and purchase use separate client actions', async (t) => {
  const owner = 'test-owner'
  const initData = ref('signed-local-fixture')
  const user = ref({ id: owner })
  const balance = ref(2)
  const calls = []
  const mounts = []
  const views = []
  const data = new Map()
  const storage = { getItem: (key) => data.get(key) ?? null, setItem: (key, value) => data.set(key, value) }
  const globals = {
    useArcanumLocale: () => ({ t: key => ru[key] }),
    ref, computed, watch, shallowRef, localStorage: storage, window: new EventTarget(),
    document: Object.assign(new EventTarget(), { visibilityState: 'visible' }),
    onBeforeUnmount: (fn) => mounts.push(fn),
    useTelegram: () => ({ initData, user, balance, refreshAccount: async () => true, refreshReferralData: async () => {} }),
    $fetch: async (path, options) => {
      calls.push({ path, options })
      return reply(path, options)
    },
  }
  const previous = Object.getOwnPropertyDescriptors(globalThis)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, value })
  t.after(() => {
    mounts.forEach((fn) => fn())
    for (const key of Object.keys(globals)) {
      if (previous[key]) Object.defineProperty(globalThis, key, previous[key])
      else delete globalThis[key]
    }
  })
  let reply = async () => completed
  function mount() {
    const interpretation = ref(null)
    const view = useTelegramResultReading(interpretation, () => {})
    views.push(view)
    view.enable()
    return { view, interpretation, unmount: mounts.at(-1) }
  }
  const first = prepareTelegramReading(storage, owner, selection)
  const firstView = mount()
  await flush()
  assert.equal(calls.length, 1)
  assert.equal(calls[0].path, '/api/telegram/free-reading')
  assert.equal(calls[0].options.body.readingId, first.readingId)
  firstView.unmount()

  const reload = mount()
  await flush()
  assert.match(calls.at(-1).path, /\/recover$/)
  assert.equal(calls.filter(({ path }) => path.endsWith('/free-reading')).length, 1)
  assert.equal(reload.interpretation.value, 'saved text')
  reload.unmount()

  reply = async () => failed
  const failedView = mount()
  await flush()
  assert.equal(readTelegramReadingDraft(storage, owner).readingId, first.readingId)
  assert.match(failedView.view.message.value, /недоступен/)
  assert.equal(balance.value, 0)
  assert.equal(calls.filter(({ path }) => path.endsWith('/free-reading')).length, 1)
  balance.value = 2 // A purchase refreshes balance, never dispatches a start.
  await nextTick()
  assert.equal(calls.filter(({ path }) => path.endsWith('/free-reading')).length, 1)

  let release
  reply = async (path) => path.endsWith('/free-reading') ? new Promise((resolve) => { release = resolve }) : completed
  failedView.view.retry()
  failedView.view.retry()
  const retried = readTelegramReadingDraft(storage, owner)
  assert.notEqual(retried.readingId, first.readingId)
  assert.equal(calls.filter(({ path }) => path.endsWith('/free-reading')).length, 2)
  assert.equal(calls.at(-1).options.body.readingId, retried.readingId)

  saveTelegramReadingDraft(storage, 'other-account', { ...selection, readingId: 'other-reading' })
  user.value = { id: 'other-account' }
  initData.value = 'other-signed-fixture'
  await nextTick()
  await flush()
  release({ ...completed, interpretation: 'late result from previous account' })
  await flush()
  assert.match(calls.at(-1).path, /other-reading\/recover$/)
  assert.equal(failedView.interpretation.value, 'saved text')
  assert.equal(JSON.stringify([...data.values()]).includes('signed-fixture'), false)
  failedView.unmount()

  reply = async () => ({ status: 'not_found' })
  saveTelegramReadingDraft(storage, 'other-account', { ...selection, readingId: 'uncertain', startAttempted: true })
  const uncertain = mount()
  await flush()
  assert.equal(uncertain.view.canContinue.value, false)
  uncertain.view.continueReading()
  assert.equal(calls.filter(({ path }) => path.endsWith('/free-reading')).length, 2)
  assert.match(calls.at(-1).path, /uncertain\/recover$/)
  assert.equal(views.length, 4)
})

test('status polling honors retry hints and cancellation, then stops on terminal status', async () => {
  const delays = []
  let requests = 0
  const result = await requestTelegramReadingWithRecovery(async () => {
    requests++
    return requests === 1 ? { status: 'processing', retryAfterMs: 4000 } : failed
  }, { sleep: async (ms) => { delays.push(ms) } })
  assert.equal(result, failed)
  assert.deepEqual(delays, [4000])
  let transient = true
  let temporaryChecks = 0
  assert.equal(await requestTelegramReadingWithRecovery(async () => {
    if (transient) {
      transient = false
      throw Object.assign(new Error('Unavailable'), { statusCode: 503 })
    }
    return completed
  }, { sleep: async () => {}, onRetry: () => temporaryChecks++, onProcessing: () => assert.fail('No processing outcome') }), completed)
  assert.equal(temporaryChecks, 1)
  const controller = new AbortController()
  const polling = requestTelegramReadingWithRecovery(async () => ({ status: 'processing' }), {
    signal: controller.signal, onProcessing: () => controller.abort(),
  })
  await assert.rejects(polling, { name: 'AbortError' })
  assert.match(readingCreditMessage('skipped_refunded', key => ru[key]), /не начислен/)
  assert.match(readingCreditMessage('unconfirmed', key => ru[key]), /пока не подтверждено/)
})
