<script setup lang="ts">
const telegram = useTelegram()
const actionMessage = ref('')
const showManualLink = ref(false)
const titleId = useId()

watch(telegram.user, () => {
  actionMessage.value = ''
  showManualLink.value = false
})
onMounted(() => {
  if (!telegram.referralData.value && !telegram.referralError.value) {
    void telegram.refreshReferralData()
  }
})

const copyText = async (value: string) => {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // Try the compatibility path used by older Telegram webviews.
  }

  const input = document.createElement('textarea')
  input.value = value
  input.setAttribute('readonly', '')
  input.style.position = 'fixed'
  input.style.opacity = '0'
  document.body.append(input)
  input.select()
  try {
    return document.execCommand('copy')
  } catch {
    return false
  } finally {
    input.remove()
  }
}

const copyReferralLink = async () => {
  const link = telegram.referralData.value?.referralLink
  if (!link) return

  const copied = await copyText(link)
  showManualLink.value = !copied
  actionMessage.value = copied
    ? 'Ссылка скопирована.'
    : 'Не удалось скопировать ссылку. Скопируйте её вручную.'
}

const shareReferralLink = async () => {
  const link = telegram.referralData.value?.referralLink
  if (!link) return

  actionMessage.value = ''
  showManualLink.value = false
  const shareText = 'Присоединяйся к моему приложению с раскладами Таро!'
  const telegramShareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`
  try {
    if (telegram.openTelegramShare(telegramShareUrl)) return
  } catch {
    // Fall back to the browser share options.
  }

  if (navigator.share) {
    try {
      await navigator.share({ title: 'Приглашение в Mini App', text: shareText, url: link })
      return
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') return
    }
  }

  await copyReferralLink()
}
</script>

<template>
  <section
    v-if="telegram.isTelegram.value && telegram.user.value"
    :aria-labelledby="titleId"
    class="rounded-2xl border border-white/20 bg-white/5 p-3.5"
  >
    <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 :id="titleId" class="referral-title">Пригласите друга</h2>
      <span class="rounded-full bg-white/10 px-2.5 py-0.5 text-sm">+1 расклад</span>
    </div>
    <p class="mt-1 text-sm opacity-85">
      Получите бесплатный расклад после первого успешного расклада друга.
    </p>

    <UiTextPreloader
      v-if="telegram.referralLoading.value && !telegram.referralData.value"
      class="mt-3"
      message="Загружаем данные приглашений"
    />
    <div v-else-if="telegram.referralError.value" class="mt-3 text-sm" role="alert">
      <p class="mb-2">{{ telegram.referralError.value }}</p>
      <button type="button" class="btn" @click="telegram.refreshReferralData">
        Повторить загрузку
      </button>
    </div>
    <template v-else-if="telegram.referralData.value">
      <div class="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          class="grow cursor-pointer rounded-full bg-white px-[10px] py-[5px] text-sm font-medium text-[#382b2e] transition-colors hover:bg-white/90 focus-visible:outline-2 focus-visible:outline-offset-2"
          @click="shareReferralLink"
        >
          Поделиться
        </button>
        <button
          type="button"
          class="grow cursor-pointer rounded-full border border-white/30 px-[10px] py-[5px] text-sm transition-colors hover:bg-white/10 focus-visible:outline-2 focus-visible:outline-offset-2"
          @click="copyReferralLink"
        >
          Копировать ссылку
        </button>
      </div>
      <p v-if="actionMessage" class="mt-2 text-sm" role="status">
        {{ actionMessage }}
      </p>
      <input
        v-if="showManualLink"
        class="mt-2 w-full rounded-lg border border-white/30 px-3 py-2 text-sm"
        type="text"
        aria-label="Ссылка-приглашение"
        readonly
        :value="telegram.referralData.value.referralLink"
      >
    </template>
  </section>
</template>

<style scoped>
.referral-title {
  font-family: "Gosznak", sans-serif;
  font-size: 1.125rem;
  line-height: 1.25;
}
</style>
