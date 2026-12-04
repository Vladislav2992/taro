import { shallowRef } from 'vue'
import { createMockBackend } from './backend'
import type { MockInvoiceStatus } from './backend'

export const mockBackend = createMockBackend(localStorage)
export const mockInvoice = shallowRef<{ url: string; callback: (status: MockInvoiceStatus) => void }>()
