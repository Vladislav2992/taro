<script setup lang="ts">
const telegram = useTelegram()
</script>

<template>
  <UiTextPreloader v-if="telegram.isTelegram.value && telegram.accountLoading.value" message="Подключаемся к Telegram" />
  <p v-else-if="telegram.isTelegram.value && !telegram.user.value && telegram.authError.value" class="text-center" role="alert">
    {{ telegram.authError.value }}
  </p>
  <div
    v-if="telegram.isTelegram.value && telegram.user.value"
    class="mx-auto mt-auto mt-6 flex w-full max-w-md flex-col gap-3 pb-4"
  >
    <div class="flex items-center text-white/60" aria-hidden="true">
      <span class="h-px flex-1 bg-linear-to-r from-transparent to-current" />
      <span class="h-px flex-1 bg-linear-to-l from-transparent to-current" />
    </div>
    <TelegramCreditBalance />
    <TelegramReferralShare />
  </div>
</template>
