import { installTaroMock } from '../utils/taro-client'

export default defineNuxtPlugin({
  name: 'taro-mock',
  async setup() {
    if (!import.meta.dev) return
    const { mockBackend, mockInvoice } = await import('./session')
    installTaroMock(mockBackend.request)
    const fakeSdk = {
      WebApp: {
        initData: 'mock-session',
        colorScheme: 'dark',
        openInvoice: (url: string, callback: NonNullable<typeof mockInvoice.value>['callback']) => {
          mockInvoice.value = { url, callback }
        },
      },
    }
    Object.assign(window, { Telegram: fakeSdk })
    useState('taro-mock-enabled', () => false).value = true
  },
})
