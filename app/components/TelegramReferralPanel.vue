<script setup lang="ts">
const telegram = useTelegram()
const actionMessage = ref('')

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
  const copied = document.execCommand('copy')
  input.remove()
  return copied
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
  if (telegram.openTelegramShare(telegramShareUrl)) return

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
    class="mx-auto mt-8 w-full max-w-xl rounded-2xl border border-primary/40 p-5"
    aria-labelledby="telegram-referral-title"
  >
    <h2 id="telegram-referral-title" class="mb-3 text-center text-xl font-semibold">
      Приглашайте друзей
    </h2>

    <p class="mb-4 text-center text-sm opacity-80">
      Бесплатных раскладов: <strong>{{ telegram.balance.value ?? 'Загрузка…' }}</strong>
    </p>

    <div v-if="telegram.referralLoading.value" class="text-center" role="status">
      Загружаем данные приглашений…
    </div>
    <div v-else-if="telegram.referralError.value" class="text-center" role="alert">
      <p class="mb-3">{{ telegram.referralError.value }}</p>
      <button class="rounded-xl border px-4 py-2" @click="telegram.refreshReferralData">
        Повторить загрузку
      </button>
    </div>
    <template v-else-if="telegram.referralData.value">
      <label class="mb-2 block text-sm" for="telegram-referral-link">Ваша ссылка-приглашение</label>
      <input
        id="telegram-referral-link"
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

      <p class="mt-4 text-center text-sm">
        Приглашено: {{ telegram.referralData.value.invitedCount }} ·
        Наград получено: {{ telegram.referralData.value.rewardedCount }}
      </p>
      <p v-if="actionMessage" class="mt-2 text-center text-sm" role="status">
        {{ actionMessage }}
      </p>
    </template>
  </section>
</template>
