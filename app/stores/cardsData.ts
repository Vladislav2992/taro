import { ref } from 'vue'
import { defineStore } from 'pinia'
import type { ICard } from '~~/shared/types'
import cardsList from './cards.json'

export const useCardsStore = defineStore('cards', () => {
  const cards = ref<ICard[]>(cardsList)

  return { cards }
})
