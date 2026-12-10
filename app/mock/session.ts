import { shallowRef } from 'vue'
import { createMockBackend } from './backend'
import type { MockInvoiceStatus } from './backend'

export const mockBackend = createMockBackend(localStorage)
export const mockInvoice = shallowRef<{ url: string; callback: (status: MockInvoiceStatus) => void }>()
export const mockBackButtonVisible = shallowRef(false)
let onBack: (() => void) | undefined

export const mockTelegramBackButton = {
  show: () => { mockBackButtonVisible.value = true },
  hide: () => { mockBackButtonVisible.value = false },
  onClick: (callback: () => void) => { onBack = callback },
  offClick: (callback: () => void) => { if (onBack === callback) onBack = undefined },
  press: () => { if (mockBackButtonVisible.value) onBack?.() },
}
