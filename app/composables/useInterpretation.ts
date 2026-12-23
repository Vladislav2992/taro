import { taroFetch } from '../utils/taro-client'

import type { ICard, ICardLayout } from '~~/shared/types'

export const useInterpretation = () => {
  const { t, locale } = useArcanumLocale()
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
          question, locale: locale.value,
        }
      })
      interpretation.value = data as string
    } catch {
      error.value = t('generationError')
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
