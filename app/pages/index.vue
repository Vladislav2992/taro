<script lang="ts" setup>
import { taroStorage } from '../utils/taro-client'
import { readTelegramReadingDraft } from '../utils/telegram-reading-draft'

const telegram = useTelegram()
const mounted = ref(false)
onMounted(() => { mounted.value = true })
const canOpenLastReading = computed(() => {
  const owner = telegram.user.value?.id
  return mounted.value && owner && readTelegramReadingDraft(taroStorage(), owner)
})
</script>

<template>
  <template v-if="telegram.initialized.value">
    <NuxtLink to="/account" class="absolute right-0 top-[-64px]">
      <TelegramUserPhoto :with-name="false" />
    </NuxtLink>
  </template>
  <StartSpread />
  <NuxtLink v-if="canOpenLastReading" to="/result" class="app-button mx-auto mb-4">
    Открыть последний расклад
  </NuxtLink>
  <ClientOnly>
    <TelegramReferralPanel />
  </ClientOnly>
</template>
