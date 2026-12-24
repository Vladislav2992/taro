<script setup lang="ts">
const { t } = useArcanumLocale()
import type { TelegramWebApp } from '~/composables/useTelegram'

withDefaults(
  defineProps<{withName?: boolean}>(),
  { withName: true }
)

const telegram = useTelegram()
const failedPhoto = ref<string>()

const profile = computed(() => {
  if (!import.meta.client || !telegram.user.value) return null

  // SDK fields are for display only. The server response supplies the account ID.
  const webApp = (window as Window & { Telegram?: { WebApp?: TelegramWebApp } }).Telegram?.WebApp
  const user = webApp?.initDataUnsafe?.user
  return user && String(user.id) === telegram.user.value.id ? user : null
})

const name = computed(() => [profile.value?.first_name, profile.value?.last_name]
  .filter(Boolean).join(' ').trim() || telegram.user.value?.firstName)
const photo = computed(() => {
  const url = profile.value?.photo_url
  return url?.startsWith('https://') && url !== failedPhoto.value ? url : undefined
})
</script>

<template>
  <template v-if="telegram.isTelegram.value">
    <p v-if="telegram.authError.value" class="text-sm" role="alert">
      {{ telegram.authError.value }}
    </p>

    <template v-if="telegram.user.value">      
        <img
          v-if="photo"
          :key="photo"
          :src="photo"
          alt=""
          width="40"
          height="40"
          referrerpolicy="no-referrer"
          class="size-10 shrink-0 rounded-full object-cover"
          @error="failedPhoto = photo"
        >
        <span v-else aria-hidden="true" class="grid size-10 shrink-0 place-items-center rounded-full bg-white/10 text-xl">
          {{ name?.[0]?.toLocaleUpperCase() || '♙' }}
        </span>
        <div v-if="withName" class="min-w-0 wrap-anywhere">
          <p class="font-semibold">{{ name || t('profile') }}</p>
          <p v-if="profile?.username" class="text-sm text-white/75">@{{ profile.username }}</p>
        </div>
    </template>
  </template>
</template>
