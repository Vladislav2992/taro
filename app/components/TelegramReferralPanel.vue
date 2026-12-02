<script setup lang="ts">
const telegram = useTelegram()
</script>

<template>
  <TextPreloader v-if="telegram.isTelegram.value && telegram.accountLoading.value" message="Подключаемся к Telegram" />
  <p v-else-if="telegram.isTelegram.value && !telegram.user.value && telegram.authError.value" class="text-center" role="alert">
    {{ telegram.authError.value }}
  </p>
  <section
    v-if="telegram.isTelegram.value && telegram.user.value"
    class="mx-auto mt-8 w-full max-w-xl rounded-2xl border border-primary/40 p-5"
    aria-labelledby="telegram-referral-title"
  >
    <h2 id="telegram-referral-title" class="mb-3 text-center text-xl font-semibold">
      Приглашайте друзей
    </h2>

    <p class="mb-4 text-center text-sm opacity-80">
      Бесплатных раскладов: <strong>{{ telegram.balance.value ?? 'Загрузка…' }}</strong>
    </p>

    <TelegramReferralShare />
    <p v-if="telegram.referralData.value" class="mt-4 text-center text-sm">
      Приглашено: {{ telegram.referralData.value.invitedCount }} ·
      Наград получено: {{ telegram.referralData.value.rewardedCount }}
    </p>
  </section>
</template>
