import { computed } from 'vue'
import { defineStore } from 'pinia'
import { localizedDeck } from '~~/shared/utils/localized-catalog'

export const useCardsStore = defineStore('cards', () => {
  const { locale } = useArcanumLocale()
  const cards = computed(() => localizedDeck(locale.value))

  return { cards }
})
