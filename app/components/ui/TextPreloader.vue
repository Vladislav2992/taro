<script lang="ts" setup>
const props = defineProps<{ message?: string }>()

const loadingPhrases: string[] = [
  'Тасуем колоду Таро',
  'Сверяем положение звезд',
  'Составляем натальную карту',
  'Расшифровываем руны',
  'Гадаем на кофейной гуще',
  'Читаем линии судьбы',
  'Настраиваем кристальные сферы',
  'Подключаемся к Вселенскому разуму',
  'Расчищаем энергетические каналы',
  'Анализируем кармический долг',
  'Ищем ответы в хрустальном шаре',
  'Синхронизируем чакры',
  'Расшифровываем послание духов',
  'Изучаем лунные фазы',
  'Подготавливаем магический ритуал',
  'Настраиваем астральный компас',
  'Читаем знаки Вселенной',
  'Подключаемся к матрице судьбы',
  'Активируем третий глаз',
  'Готовим предсказание будущего',
  'Заряжаем энергией кристаллы',
  'Расставляем карты Ленорман',
  'Слушаем голос интуиции',
  'Открываем портал в будущее',
  'Настраиваем вибрации Вселенной',
  'Ищем скрытые знаки судьбы',
  'Подготавливаем магический артефакт',
  'Читаем послание из параллельного мира'
]

const text = ref<string>('')
let interval: ReturnType<typeof setInterval> | undefined

const showRandomPhrase = (): void => {
  const index = Math.floor(Math.random() * loadingPhrases.length)
  if (loadingPhrases[index]) text.value = loadingPhrases[index]
}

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
  z-index: 999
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
