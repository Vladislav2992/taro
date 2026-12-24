<script lang="ts" setup>
import { taroStorage } from '../utils/taro-client'
import { readTelegramReadingDraft } from '../utils/telegram-reading-draft'

const { t } = useArcanumLocale()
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
    <div class="flex items-center gap-4 absolute right-0 top-[-64px]">
      <LanguageSelect />
      <NuxtLink to="/account" class="">
        <TelegramUserPhoto :with-name="false" />
      </NuxtLink>
    </div>
  </template>
  <StartSpread />
  <NuxtLink v-if="canOpenLastReading" to="/result" class="app-button mx-auto mb-4">
    {{ t('lastReading') }}
  </NuxtLink>
  <ClientOnly>
    <TelegramReferralPanel />
  </ClientOnly>
</template>
