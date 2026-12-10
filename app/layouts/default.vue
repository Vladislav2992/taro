<script lang="ts" setup>
const route = useRoute()

useSeoMeta({
  title: 'Таро Гадание Онлайн | Расклады на любовь, работу и будущее',
  description: 'Точные онлайн расклады на картах Таро. Получите ответ на свой вопрос. Гадание на любовь, отношения, карьеру и будущее. Профессиональные толкования.',
  ogTitle: 'Таро Гадание Онлайн - Получите Ответ Судьбы',
  ogDescription: 'Онлайн расклады на картах Таро. Узнайте что ждет вас в будущем.',
  ogImage: '/images/tarot-og-image.jpg',
  twitterCard: 'summary_large_image',
})
</script>

<template>
    <div class="container flex flex-col min-h-screen" :class="{ 'account-safe-area': route.path === '/account' || route.path.startsWith('/account/') }">
      <UiAppHeader />
      <main class="">
        <slot />
      </main>
      <UiAppFooter />
    </div>
</template>

<style scoped>
.account-safe-area {
  padding-top: max(env(safe-area-inset-top, 0px), var(--tg-safe-area-inset-top, 0px), var(--tg-content-safe-area-inset-top, 0px));
  padding-right: max(15px, env(safe-area-inset-right, 0px), var(--tg-safe-area-inset-right, 0px), var(--tg-content-safe-area-inset-right, 0px));
  padding-bottom: max(env(safe-area-inset-bottom, 0px), var(--tg-safe-area-inset-bottom, 0px), var(--tg-content-safe-area-inset-bottom, 0px));
  padding-left: max(15px, env(safe-area-inset-left, 0px), var(--tg-safe-area-inset-left, 0px), var(--tg-content-safe-area-inset-left, 0px));
}
</style>
