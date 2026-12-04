import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { ICardLayout } from '~~/shared/types'
import { taroFetch } from '../utils/taro-client'
const BASE_URL = import.meta.env.VITE_API_BASE_URL

export const useCardsLayout = defineStore('cardsLayouts', () => {
  const layouts = ref<ICardLayout[]>([])
  const isLoading = ref<boolean>(false)
  const fetchLayouts = async (params='') => {
    try {
      isLoading.value = true
      const path = `/layout${params ? '?' + params : ''}`
      const data = await taroFetch<ICardLayout[]>(path, { retry: 0 }, `${BASE_URL}${path}`)
      if (params) return data || []
      return layouts.value = data || []
    }
    catch (error) {
      console.error(error)
      return []
    }
    finally {
      isLoading.value = false
    }
  }

  return { layouts, fetchLayouts, isLoading }
})
