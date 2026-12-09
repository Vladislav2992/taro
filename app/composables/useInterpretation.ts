import { taroFetch } from '../utils/taro-client'

import type { ICard, ICardLayout } from '~~/shared/types'

export const useInterpretation = () => {
  const isLoading = ref(false)
  const interpretation = ref<string | null>(null)
  const error = ref<string | null>(null)

  const generateInterpretation = async (
    cards: ICard[],
    layout: ICardLayout,
    question?: string
  ) => {
    isLoading.value = true
    interpretation.value = null 
    error.value = null

    try {
      const data = await taroFetch('/api/interpretation', {
        method: 'POST',
        body: {
          cards,
          layout,
          question
        }
      })
      interpretation.value = data as string
    } catch {
      error.value = 'Ошибка при генерации интерпретации'
    } finally {
      isLoading.value = false
    }
  }

  return {
    isLoading,
    interpretation,
    error,
    generateInterpretation
  }
}
