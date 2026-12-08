import { spawn } from 'node:child_process'

const scenario = process.argv[2]
const cases = new Set(['fencing', 'commit', 'financial', 'load', 'recovery-correctness', 'recovery-throughput', 'webhook'])
if (!cases.has(scenario)) throw new Error('Unknown Telegram PostgreSQL scenario')

const env = { ...process.env }
for (const key of ['TARO_TEST_READING_SCENARIO', 'TARO_TEST_WEBHOOK_ONLY', 'TARO_TEST_REFUNDS_ONLY', 'TARO_TEST_CHECKOUT_LATENCY']) {
  delete env[key]
}
const suite = scenario === 'webhook' ? 'telegram-webhook-postgres' : 'telegram-referrals'
if (scenario !== 'webhook') env.TARO_TEST_READING_SCENARIO = scenario
const child = spawn(process.execPath, ['--experimental-strip-types', '--test', `tests/${suite}.test.mjs`], {
  env, stdio: 'inherit',
})
child.on('exit', (code) => { process.exitCode = code ?? 1 })
child.on('error', (error) => {
  console.error('Could not start the PostgreSQL test runner', error.code)
  process.exitCode = 1
})
