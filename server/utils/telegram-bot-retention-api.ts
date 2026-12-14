type TelegramButton = { text: string } & ({ url: string } | { callback_data: string })

export type TelegramDelivery =
  | { status: 'sent'; messageId: number }
  | { status: 'unknown'; code: string }
  | { status: 'failed'; code: string; retryAfter?: number; blocked?: boolean }

async function callBot(token: string, method: 'sendMessage' | 'answerCallbackQuery', body: object, request: typeof fetch) {
  try {
    const response = await request(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(3_000),
      body: JSON.stringify(body),
    })
    // Rate limiting can also be returned without a JSON envelope.
    const data = await response.json().catch(() => null)
    return { status: response.status, data }
  } catch {
    // The HTTP request may have reached Telegram. Never retry it here.
    return null
  }
}

export async function sendBotMessage(token: string, chatId: string, text: string,
  buttons: TelegramButton[][], silent = false, request = fetch): Promise<TelegramDelivery> {
  const response = await callBot(token, 'sendMessage', {
    chat_id: chatId, text, disable_notification: silent, reply_markup: { inline_keyboard: buttons },
  }, request)
  const messageId = response?.data?.result?.message_id
  if (response?.status === 200 && response.data?.ok === true && Number.isSafeInteger(messageId)) {
    return { status: 'sent', messageId }
  }
  if (response?.status === 429 || response?.data?.error_code === 429) {
    const delay = response.data?.parameters?.retry_after
    return { status: 'failed', code: 'rate_limit', retryAfter: Number.isSafeInteger(delay) && delay > 0 ? delay : 60 }
  }
  if (response && response.status >= 400 && response.status < 500 && response.data?.ok === false) {
    const blocked = response.status === 403 && response.data.error_code === 403
      && typeof response.data.description === 'string' && /bot was blocked by the user/i.test(response.data.description)
    return { status: 'failed', code: blocked ? 'blocked' : `telegram_${response.status}`, blocked }
  }
  return { status: 'unknown', code: response ? 'indeterminate_response' : 'transport' }
}

export async function acknowledgeBotCallback(token: string, callbackId: string, request = fetch) {
  await callBot(token, 'answerCallbackQuery', { callback_query_id: callbackId }, request)
}
