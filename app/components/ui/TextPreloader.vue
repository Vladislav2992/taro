<script lang="ts" setup>
const { t } = useArcanumLocale()
const props = defineProps<{ message?: string }>()

const loadingPhrases = computed(() => [
  t('progress0'),
  t('progress1'),
  t('progress2'),
  t('progress3'),
  t('progress4'),
  t('progress5'),
  t('progress6'),
  t('progress7'),
  t('progress8'),
  t('progress9'),
  t('progress10'),
  t('progress11'),
  t('progress12'),
  t('progress13'),
  t('progress14'),
  t('progress15'),
  t('progress16'),
  t('progress17'),
  t('progress18'),
  t('progress19'),
  t('progress20'),
  t('progress21'),
  t('progress22'),
  t('progress23'),
  t('progress24'),
  t('progress25'),
  t('progress26'),
  t('progress27')
])

const text = ref<string>('')
let interval: ReturnType<typeof setInterval> | undefined

const showRandomPhrase = (): void => {
  const index = Math.floor(Math.random() * loadingPhrases.value.length)
  text.value = loadingPhrases.value[index] ?? ''
}

watch(loadingPhrases, showRandomPhrase)
onMounted(() => {
  watch(() => Boolean(props.message), (hasMessage) => {
    clearInterval(interval)
    interval = undefined
    if (hasMessage) return
    showRandomPhrase()
    interval = setInterval(showRandomPhrase, 5000)
  }, { immediate: true })
})

onUnmounted(() => {
  if (interval) clearInterval(interval)
})

</script>

<template>
  <div class="loader" role="status">
    <div class="loader-content">
      <span>{{ message || text }}…</span>
    </div>
  </div>
</template>

<style lang="sass" scoped>
.loader
  margin-top: 20px
  display: flex
  align-items: center
  justify-content: center
.loader-content
  height: fit-content
  overflow: hidden
  span
    display: block
    animation: translate 5s infinite

@keyframes translate
  0% 
    opacity: 0
    transform: translateY(-100%)
  20%,
  80%
    opacity: 1
    transform: translateY(0%)
  100%
    opacity: 0
    transform: translateY(100%)

@media (prefers-reduced-motion: reduce)
  .loader-content span
    animation: none
</style>
