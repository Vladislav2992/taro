process.env.TARO_TEST_WEBHOOK_ONLY = '1'
process.env.TARO_TEST_CHECKOUT_LATENCY = '1'
await import('./telegram-referrals.test.mjs')
