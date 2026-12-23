<script setup lang="ts">
import { findLayout } from '~~/shared/data/layout-catalog'
const { t, locale, layoutText } = useArcanumLocale()
import type { SavedTelegramReadingPage } from '~~/shared/types/saved-telegram-reading'
import { formatSavedReadingDate, savedReadingErrorStatus } from '~/composables/useSavedReadingsAccess'

const { session, checkingAccess, accessMessage, request } = useSavedReadingsAccess()
function displayName(reading: SavedTelegramReadingPage['items'][number]) {
  const layout = findLayout(reading.spreadId)
  return layout ? layoutText(layout).name : reading.spreadName || t('tarot')
}
const items = ref<SavedTelegramReadingPage['items']>([])
const nextCursor = ref<string | null>(null)
const loading = ref(false)
const error = ref('')
const unauthorized = ref(false)
let controller: AbortController | undefined

async function loadPage() {
  const signal = controller?.signal
  if (!signal || signal.aborted || loading.value || unauthorized.value) return

  loading.value = true
  error.value = ''
  const query = nextCursor.value ? `?cursor=${encodeURIComponent(nextCursor.value)}` : ''
  try {
    const page = await request<SavedTelegramReadingPage>(`/api/telegram/readings${query}`, signal)
    if (signal.aborted) return
    items.value.push(...page.items)
    nextCursor.value = page.nextCursor
  } catch (cause) {
    if (signal.aborted) return
    if (savedReadingErrorStatus(cause) === 401) {
      items.value = []
      nextCursor.value = null
      unauthorized.value = true
    } else {
      error.value = t('historyError')
    }
  } finally {
    if (!signal.aborted) loading.value = false
  }
}

watch(session, (value, _, onCleanup) => {
  items.value = []
  nextCursor.value = null
  loading.value = false
  error.value = ''
  unauthorized.value = false
  if (!value) return

  const current = new AbortController()
  controller = current
  onCleanup(() => current.abort())
  void loadPage()
}, { immediate: true })
</script>

<template>
  <div class="flex flex-col gap-4">
    <ClientOnly>
      <template #fallback>
        <UiAppPreloader />
      </template>

      <p v-if="checkingAccess || (loading && !items.length)" role="status">
        <UiAppPreloader />
      </p>
      <p v-else-if="!session || unauthorized" role="status">
        {{ unauthorized ? t('expiredSession') : accessMessage }}
      </p>
      <template v-else>
        <ul v-if="items.length" class="grid gap-3">
          <li v-for="reading in items" :key="reading.readingId">
            <NuxtLink
              :to="`/account/readings/${reading.readingId}`"
              class="flex items-center gap-3 rounded-2xl bg-white/5 p-3 transition-colors hover:bg-white/10"
            >
              <div class="min-w-0 flex-1 wrap-anywhere">
                <h2 class="text-lg">{{ displayName(reading) }}</h2>
                <time v-if="reading.createdAt" :datetime="reading.createdAt" class="text-sm text-white/75">
                  {{ formatSavedReadingDate(reading.createdAt, locale) }}
                </time>
              </div>
              <UiIconArrow class="h-auto w-8 shrink-0 opacity-65" aria-hidden="true" />
            </NuxtLink>
          </li>
        </ul>
        <div v-else-if="!error" class="rounded-2xl bg-white/5 p-4">
          <p class="mb-3">{{ t('emptyHistory') }}</p>
          <NuxtLink to="/" class="app-button app-button--primary">{{ t('firstReading') }}</NuxtLink>
        </div>

        <div v-if="error" class="flex flex-col items-start gap-2">
          <p role="alert">{{ error }}</p>
          <button type="button" class="app-button" @click="loadPage">{{ t('retry') }}</button>
        </div>
        <button v-else-if="nextCursor" type="button" class="app-button self-center" :disabled="loading" @click="loadPage">
          {{ loading ? t('loading') : t('more') }}
        </button>
      </template>
    </ClientOnly>
  </div>
</template>
