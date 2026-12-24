<script setup lang="ts">
import { taroFetch } from '~/utils/taro-client'
import { isLocale } from '~~/shared/utils/locale'

const { t, locale, revision } = useArcanumLocale()
const telegram = useTelegram()
const busy = ref(false)
const failed = ref(false)

async function save(event: Event) {
  const input = event.target as HTMLSelectElement
  const next = input.value
  input.value = locale.value
  if (!isLocale(next) || busy.value) return
  const session = telegram.initData.value
  busy.value = true
  failed.value = false
  try {
    await taroFetch('/api/telegram/locale', {
      method: 'POST', headers: { 'x-telegram-init-data': session }, body: { locale: next },
    })
    if (session === telegram.initData.value) {
      revision.value++
      locale.value = next
    }
  } catch {
    failed.value = true
  } finally {
    busy.value = false
  }
}
</script>

<template>
  <label v-if="telegram.user.value" class="flex flex-wrap items-center justify-between gap-2 py-3">
    <!-- {{ t('language') }} -->
    <select :value="locale" class="rounded-lg bg-black/40 p-2" :disabled="busy || telegram.accountRefreshing.value" @change="save">
      <option value="ru">Русский</option>
      <option value="pt-BR">Português (Brasil)</option>
    </select>
  </label>
  <p v-if="failed" role="alert">{{ t('localeError') }}</p>
</template>
