export const starsHistoryPageSize = 10
export const starsOrderIdPattern = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i

export interface StarsHistoryOrder {
  orderId: string
  credits: number
  amountXtr: number
  createdAt: string
  status: 'pending' | 'checkout_approved' | 'paid' | 'refund_pending' | 'refunded'
}

export interface StarsHistoryPage {
  items: StarsHistoryOrder[]
  nextCursor: string | null
}
