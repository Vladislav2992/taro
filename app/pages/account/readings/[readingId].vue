<script setup lang="ts">
import type { SavedTelegramReading } from '~~/shared/types/saved-telegram-reading'
import { findLayout } from '~~/shared/data/layout-catalog'
import { savedReadingErrorStatus } from '~/composables/useSavedReadingsAccess'
import { resultCardsFromHistory } from '~/utils/reading-result-cards'

useSeoMeta({ title: 'Сохранённый расклад | Taro' })

const route = useRoute()
const { session, checkingAccess, accessMessage, request } = useSavedReadingsAccess()
const reading = shallowRef<SavedTelegramReading>()
const loading = ref(false)
const error = ref<'unauthorized' | 'missing' | 'failed'>()
const retry = ref(0)
const spread = computed(() => reading.value?.cards?.length ? findLayout(reading.value.spreadId) ?? null : null)
const cards = computed(() => resultCardsFromHistory(reading.value?.cards ?? null))

watch([session, () => route.params.readingId, retry], async ([auth, id], _, onCleanup) => {
  reading.value = undefined
  error.value = undefined
  loading.value = false
  if (!auth || typeof id !== 'string') return

  const controller = new AbortController()
  onCleanup(() => controller.abort())
  loading.value = true
  try {
    const result = await request<SavedTelegramReading>(`/api/telegram/readings/${encodeURIComponent(id)}`, controller.signal)
    if (!controller.signal.aborted) reading.value = result
  } catch (cause) {
    if (controller.signal.aborted) return
    const status = savedReadingErrorStatus(cause)
    error.value = status === 401 ? 'unauthorized' : status === 404 || status === 400 ? 'missing' : 'failed'
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
}, { immediate: true })
</script>

<template>
  <SpreadReadingResult
    :spread="spread"
    :title="reading?.spreadName"
    :cards="cards"
    :interpretation="reading?.interpretation"
  >
    <template #back>
      <NuxtLink
        :to="{ path: '/account', query: { tab: 'readings' } }"
        aria-label="Мои расклады"
        class="absolute left-0 -inset-y-1 flex w-11 rotate-180 items-center opacity-50 transition-opacity hover:opacity-100 focus-visible:opacity-100"
      >
        <UiIconArrow aria-hidden="true" />
      </NuxtLink>
    </template>

    <template #status>
      <ClientOnly>
        <template #fallback>
          <p role="status"><UiAppPreloader /></p>
        </template>

        <p v-if="checkingAccess || loading" role="status"><UiAppPreloader /></p>
        <p v-else-if="!session" role="status">{{ accessMessage }}</p>
        <p v-else-if="error === 'unauthorized'" role="alert">Вход истёк. Откройте приложение заново из чата с ботом Taro.</p>
        <p v-else-if="error === 'missing'" role="status">Расклад не найден.</p>
        <div v-else-if="error === 'failed'" class="flex flex-col items-start gap-2">
          <p role="alert">Не удалось загрузить расклад.</p>
          <button type="button" class="app-button" @click="retry++">Повторить</button>
        </div>
      </ClientOnly>
    </template>
  </SpreadReadingResult>
</template>
