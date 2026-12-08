import type { ICard, ICardLayout } from '~~/shared/types'

interface InterpretationRequestOptions {
  timeoutMs?: number
  signal?: AbortSignal
}

export const generateDeepSeekInterpretation = async (
  cards: ICard[],
  layout: ICardLayout,
  question: string,
  options: InterpretationRequestOptions = {},
): Promise<string> => {
  const prompt = createTaroPrompt(cards, layout, question)
  const timeoutSignal = options.timeoutMs ? AbortSignal.timeout(options.timeoutMs) : undefined
  const signals = [options.signal, timeoutSignal].filter((signal): signal is AbortSignal => Boolean(signal))
  const requestSignal = signals.length > 1 ? AbortSignal.any(signals) : signals[0]
  const startedAt = performance.now()
  let requestDurationMs: number | null = null
  let responseBodyReadAndParseMs: number | null = null
  let status: number | null = null
  let model = 'unknown'

  try {
    const payload = new TextEncoder().encode(JSON.stringify({
      model: 'google/gemma-4-26b-a4b-it:free',
      models: [
        'google/gemma-4-31b-it:free',
        'nvidia/nemotron-3.5-lightning:free',
        'minimax/minimax-m3:free'
      ],
      messages: [
        {
          role: 'system',
          content: 'Ты опытный таролог. Давай глубокие, но понятные интерпретации раскладов таро.'
        },
        {
          role: 'user',
          content: prompt
        }
      ],
      stream: false,
      max_tokens: 4096,
      reasoning: { 'exclude': false },
      temperature: 0.7
    }))
    // Undici can resend a replayable request body on HTTP 421.
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload)
        controller.close()
      },
    })
    const request = {
      method: 'POST',
      redirect: 'error' as const,
      duplex: 'half' as const,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.byteLength),
        'Authorization': `Bearer ${process.env.API_KEY || process.env.DEEPSEEK_API_KEY}`,
        'HTTP-Referer': 'https://taro-bice.vercel.app/',
        'X-Title': 'Tarot App'
      },
      body,
      ...(requestSignal ? { signal: requestSignal } : {}),
    }
    const response = await fetch('https://openrouter.ai/api/v1/chat/completions', request)
    requestDurationMs = Math.round(performance.now() - startedAt)
    status = response.status

    if (!response.ok) {
      await response.text()
      throw new Error(`API error: ${response.status}`)
    }

    const parseStartedAt = performance.now()
    const data = await response.json()
    responseBodyReadAndParseMs = Math.round(performance.now() - parseStartedAt)
    model = typeof data.model === 'string' ? data.model : 'unknown'
    const interpretation = data.choices?.[0]?.message?.content

    if (
      typeof interpretation !== 'string' ||
      !interpretation.trim() ||
      /^(user safety|response safety):\s*(safe|unsafe)\b/i.test(interpretation.trim())
    ) {
      console.error('API Error: model returned an invalid interpretation', {
        model,
        finishReason: data.choices?.[0]?.finish_reason
      })
      throw new Error('Model returned an invalid interpretation')
    }

    return interpretation
  } finally {
    console.info('OpenRouter interpretation timing', {
      requestDurationMs,
      responseBodyReadAndParseMs,
      httpStatus: status,
      model,
      totalDurationMs: Math.round(performance.now() - startedAt)
    })
  }
}

const createTaroPrompt = (cards: ICard[], layout: ICardLayout, question: string): string => {
  return `
РАСКЛАД: ${layout.name}
${question ? `ВОПРОС: ${question}` : 'ОБЩИЙ РАСКЛАД'}

КАРТЫ:
${cards.map((card, index) => 
  `${index + 1}.
  ${card.name}
  (${card.isReversed ? 'перевернутая' : 'прямая'}):
  Позиция карты - ${layout.positions[index]?.label ?? 'Без указанной позиции'}`
).join('\n')}

Проанализируй этот расклад таро. Учитывай:
1. Значение каждой карты в своей позиции
2. Взаимосвязи между картами  
3. Общую энергетику расклада
4. Практические рекомендации
5. Возможные предостережения

Дай развернутую интерпретацию на русском языке, сделай акцент на выводе, используй для ответа максимум 1000 токенов
`
}
