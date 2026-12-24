<script setup lang="ts">
import AppPreloader from './components/ui/AppPreloader.vue'

const { locale } = useArcanumLocale()
const { initialized, accountLoading } = useTelegram()
// Gate only the first render. Later account refreshes must never remount a reading.
const ready = ref(false)
watch(() => initialized.value && !accountLoading.value, (resolved) => {
  if (resolved) ready.value = true
}, { immediate: true })
useHead(() => ({ htmlAttrs: { lang: ready.value ? locale.value : 'und' } }))
const playground = import.meta.dev && useState('taro-mock-enabled', () => false).value
  ? defineAsyncComponent(() => import('./mock/DevPlayground.vue'))
  : null
</script>

<template>
  <AppPreloader v-if="!ready" />
  <NuxtLayout v-else>
    <NuxtPage />
  </NuxtLayout>
  <ClientOnly v-if="ready">
    <TelegramStarsPackages />
    <component :is="playground" v-if="playground" />
  </ClientOnly>
</template>
