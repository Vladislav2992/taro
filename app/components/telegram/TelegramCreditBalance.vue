<script setup lang="ts">
const { t } = useArcanumLocale()
const telegram = useTelegram()
const starsModal = useTelegramStarsModal()
</script>

<template>
  <div v-if="telegram.isTelegram.value && telegram.user.value" class="flex flex-wrap items-center justify-center gap-3">
    <p class="text-sm opacity-80">{{ t('available') }} <strong>{{ telegram.balance.value ?? t('waiting') }}</strong></p>
    <button type="button" class="app-button" @click="starsModal = true">{{ t('topUp') }}</button>
  </div>
</template>
