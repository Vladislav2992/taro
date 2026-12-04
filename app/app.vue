<script setup lang="ts">
const playground = import.meta.dev && useState('taro-mock-enabled', () => false).value
  ? defineAsyncComponent(() => import('./mock/DevPlayground.vue'))
  : null
</script>

<template>
  <NuxtLayout>
    <NuxtPage />
  </NuxtLayout>
  <ClientOnly>
    <TelegramStarsPackages />
    <component :is="playground" v-if="playground" />
  </ClientOnly>
</template>

<style scoped></style>
