<script setup lang="ts">
const { t } = useArcanumLocale()
defineProps<{ borderless?: boolean }>()

const telegram = useTelegram()
const actionMessage = ref('')
const showManualLink = ref(false)
const titleId = useId()
const toast = useTemplateRef('toast')

watch(telegram.user, () => {
  actionMessage.value = ''
  showManualLink.value = false
  toast.value?.dismiss()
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
  if (link !== telegram.referralData.value?.referralLink) return

  showManualLink.value = !copied
  actionMessage.value = copied
    ? ''
    : t('copyError')
  if (copied) toast.value?.show(t('copied'))
  else toast.value?.dismiss()
}

const shareReferralLink = async () => {
  const link = telegram.referralData.value?.referralLink
  if (!link) return

  actionMessage.value = ''
  showManualLink.value = false
  const shareText = t('shareText')
  const telegramShareUrl = `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(shareText)}`
  try {
    if (telegram.openTelegramShare(telegramShareUrl)) return
  } catch {
    // Fall back to the browser share options.
  }

  if (navigator.share) {
    try {
      await navigator.share({ title: t('inviteTitle'), text: shareText, url: link })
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
    class="rounded-2xl bg-white/5 p-3.5"
  >
    <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
      <h2 :id="titleId" class="referral-title">{{ t('invite') }}</h2>
      <span class="rounded-full bg-white/10 px-2.5 py-0.5 text-sm">{{ t('bonus') }}</span>
    </div>
    <p class="mt-1 text-sm opacity-85">
      {{ t('reward') }}
    </p>

    <UiAppPreloader
      v-if="telegram.referralLoading.value && !telegram.referralData.value"
      class="mt-3"
      :message="t('loadingInvites')"
    />
    <div v-else-if="telegram.referralError.value" class="mt-3 text-sm" role="alert">
      <p class="mb-2">{{ telegram.referralError.value }}</p>
      <button type="button" class="app-button" @click="telegram.refreshReferralData">
        {{ t('reload') }}
      </button>
    </div>
    <template v-else-if="telegram.referralData.value">
      <div class="mt-3 flex flex-wrap gap-2">
        <button
          type="button"
          class="app-button app-button--primary grow"
          @click="shareReferralLink"
        >
          {{ t('share') }}
        </button>
        <button
          type="button"
          class="app-button grow"
          @click="copyReferralLink"
        >
          {{ t('copy') }}
        </button>
      </div>
      <p v-if="actionMessage" class="mt-2 text-sm" role="status">
        {{ actionMessage }}
      </p>
      <input
        v-if="showManualLink"
        class="mt-2 w-full rounded-lg border border-white/30 px-3 py-2 text-sm"
        type="text"
        :aria-label="t('inviteLink')"
        readonly
        :value="telegram.referralData.value.referralLink"
      >
    </template>
    <UiAppToast ref="toast" />
  </section>
</template>

<style lang="sass" scoped>
.referral-title
  @include title
  font-size: 1.125rem
  line-height: 1.25
</style>
