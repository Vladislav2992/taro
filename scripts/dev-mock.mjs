import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const nuxt = fileURLToPath(new URL('../node_modules/nuxt/bin/nuxt.mjs', import.meta.url))
const child = spawn(process.execPath, [nuxt, 'dev', ...process.argv.slice(2)], {
  env: { ...process.env, TARO_DEV_MOCK: '1' },
  stdio: 'inherit',
})
child.on('exit', (code, signal) => { process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1) })
