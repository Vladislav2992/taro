<script setup lang="ts">
const telegram = useTelegram()
const starsModal = useTelegramStarsModal()
</script>

<template>
  <div v-if="telegram.isTelegram.value && telegram.user.value" class="flex flex-wrap items-center justify-center gap-3">
    <p class="text-sm opacity-80">Доступно раскладов: <strong>{{ telegram.balance.value ?? 'Загрузка…' }}</strong></p>
    <button type="button" class="app-button" @click="starsModal = true">Пополнить баланс</button>
  </div>
</template>
