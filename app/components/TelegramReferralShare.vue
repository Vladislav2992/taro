<script setup lang="ts">
const telegram = useTelegram()
const actionMessage = ref('')
const linkId = useId()

watch(telegram.user, () => { actionMessage.value = '' })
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

  actionMessage.value = await copyText(link)
    ? 'Ссылка скопирована.'
    : 'Не удалось скопировать ссылку. Скопируйте её вручную.'
}

const shareReferralLink = async () => {
  const link = telegram.referralData.value?.referralLink
  if (!link) return

  actionMessage.value = ''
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
  <div v-if="telegram.isTelegram.value && telegram.user.value">
    <p class="mb-3 text-center text-sm opacity-80">
      Пригласите друга и получите бесплатный расклад после его первого успешного расклада.
    </p>
    <TextPreloader v-if="telegram.referralLoading.value && !telegram.referralData.value" message="Загружаем данные приглашений" />
    <div v-else-if="telegram.referralError.value" class="text-center" role="alert">
      <p class="mb-3">{{ telegram.referralError.value }}</p>
      <button class="rounded-xl border px-4 py-2" @click="telegram.refreshReferralData">
        Повторить загрузку
      </button>
    </div>
    <template v-else-if="telegram.referralData.value">
      <label class="mb-2 block text-sm" :for="linkId">Ваша ссылка-приглашение</label>
      <input
        :id="linkId"
        class="mb-3 w-full rounded-xl border border-primary/30 bg-transparent px-3 py-2 text-sm"
        type="text"
        readonly
        :value="telegram.referralData.value.referralLink"
      >

      <div class="flex flex-wrap justify-center gap-2">
        <button class="rounded-xl border px-4 py-2" @click="copyReferralLink">
          Скопировать ссылку
        </button>
        <button class="rounded-xl border px-4 py-2" @click="shareReferralLink">
          Поделиться с другом
        </button>
      </div>

      <p v-if="actionMessage" class="mt-2 text-center text-sm" role="status">
        {{ actionMessage }}
      </p>
    </template>
  </div>
</template>
