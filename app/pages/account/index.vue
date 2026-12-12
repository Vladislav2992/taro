<script setup lang="ts">
import TelegramUserPhoto from '~/components/telegram/TelegramUserPhoto.vue'
const isDialogopen = ref(false)
useSeoMeta({ title: 'Личный кабинет | Taro' })

const telegram = useTelegram()

const route = useRoute()
const tabs = [
  { id: 'invite', label: 'Пригласить' },
  { id: 'readings', label: 'Мои расклады' },
  { id: 'purchases', label: 'Покупки' },
] as const
const activeTab = computed(() => tabs.find((tab) => tab.id === route.query.tab)?.id ?? 'invite')
const historyOpened = ref(false)
const purchasesOpened = ref(false)
watch(activeTab, (tab) => {
  if (tab === 'readings') historyOpened.value = true
  if (tab === 'purchases') purchasesOpened.value = true
}, { immediate: true })


</script>

<template>
  <div class="relative mx-auto flex w-full max-w-md flex-col gap-4">
    <header class="relative flex min-h-10 items-center justify-center px-12 text-center">
      <NuxtLink
        to="/"
        aria-label="На главную"
        class="absolute left-0 -inset-y-1 flex w-11 rotate-180 items-center opacity-50 transition-opacity hover:opacity-100 focus-visible:opacity-100"
      >
        <UiIconArrow aria-hidden="true" />
      </NuxtLink>
      <h1 class="title">Личный кабинет</h1>
    </header>

    <ClientOnly>
      <template #fallback>
        <UiAppPreloader />
      </template>

      <UiAppPreloader
        v-if="!telegram.initialized.value || telegram.accountLoading.value"
      />
      <section aria-label="Профиль Telegram" class="flex items-center gap-3 rounded-2xl bg-white/5 p-4">
        <TelegramUserPhoto />
      </section>

      <section aria-label="Баланс" class="rounded-2xl bg-white/5 p-4">
        <TelegramCreditBalance />
      </section>
    </ClientOnly>

    <nav aria-label="Разделы личного кабинета" class="grid grid-cols-3 gap-1 rounded-2xl bg-white/5 p-1">
      <NuxtLink
        v-for="tab in tabs"
        :key="tab.id"
        :to="{ path: '/account', query: tab.id === 'invite' ? {} : { tab: tab.id } }"
        :aria-current="activeTab === tab.id ? 'page' : 'false'"
        class="grid min-h-11 place-items-center rounded-xl px-1 py-2 text-center text-xs transition-colors sm:text-sm"
        :class="activeTab === tab.id ? 'bg-white/15 font-semibold' : 'text-white/75 hover:bg-white/10'"
      >
        {{ tab.label }}
      </NuxtLink>
    </nav>

    <ClientOnly v-if="activeTab === 'invite'">
      <TelegramReferralShare v-if="telegram.user.value" borderless />
      <p v-else class="text-sm text-white/75">Приглашения доступны после входа через Telegram.</p>
    </ClientOnly>
    <AccountReadingHistory v-if="historyOpened" v-show="activeTab === 'readings'" />
    <AccountPurchaseHistory v-if="purchasesOpened" v-show="activeTab === 'purchases'" :active="activeTab === 'purchases'" />

    <div class="dialog rounded-2xl bg-white/5">
      <button class="cursor-pointer p-3.5 w-full text-left" @click="isDialogopen = !isDialogopen">Поддержка</button>
      <div :class="['dialog__content px-3.5 pb-3.5 text-sm text-white/75', { 'opened' : isDialogopen }]">
        <div class="overflow-hidden">
          По вопросам оплаты отправьте <code>/paysupport</code> в чате с ботом Taro.
        </div>
      </div>
    </div>
  </div>
</template>

<style lang="sass" scoped>
.dialog__content
  display: grid
  grid-template-rows: 0fr
  transition: grid-template-rows .2s
  &.opened
    grid-template-rows: 1fr

</style>
