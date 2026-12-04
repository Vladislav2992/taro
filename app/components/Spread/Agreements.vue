<script setup lang="ts">
interface IAgreementsProps {
  disabled?: boolean
  error?: boolean
  telegramFree?: boolean
  telegramBalance?: number | null
}

const props = defineProps<IAgreementsProps>()

const isPolicyOpen = ref<boolean>(false)
const isAgreementOpen = ref<boolean>(false)
const isOfertaOpen = ref<boolean>(false)

const isPolicyChecked = ref<boolean>(true)
const isAgreementChecked = ref<boolean>(true)
const isOfertaChecked = ref<boolean>(true)

const isDisabled = computed(() => {
  return (
    props.disabled ||
    !isPolicyChecked.value ||
    !isAgreementChecked.value ||
    !isOfertaChecked.value
  )
})

const isModalOpen = computed(
  () => isPolicyOpen.value || isAgreementOpen.value || isOfertaOpen.value,
)
const closePolicyModal = () => {
  isPolicyOpen.value = false
  isAgreementOpen.value = false
  isOfertaOpen.value = false
}

const emit = defineEmits<{
  requestReading: []
}>()

const requestReading = () => {
  if (
    !isPolicyChecked.value ||
    !isAgreementChecked.value ||
    !isOfertaChecked.value
  )
    return

  emit('requestReading')
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div class="text-center">
      <template v-if="telegramFree"
        >Доступно раскладов: {{ telegramBalance ?? '…' }}</template
      >
    </div>

    <button
      :disabled="isDisabled"
      type="button"
      class="app-button app-button--primary self-start mx-auto"
      @click="requestReading"
    >
      {{
        telegramFree
          ? telegramBalance === 0
            ? 'Пополнить баланс'
            : 'Получить расклад'
          : 'Получить интерпретацию'
      }}
    </button>
    <div class="text-center text-sm opacity-70">
      Нажмите на карту, чтобы узнать её значение<br>
      или получите развернутое трактование от ИИ
    </div>
    <div v-if="error" class="text-red-500 text-center">
      Что-то случилось, попробуйте ещё раз
    </div>
  </div>

  <Transition name="modal">
    <UiAppModal v-if="isModalOpen" @close="closePolicyModal">
      <DocumentsPolicy v-if="isPolicyOpen" />
      <DocumentsAgreement v-else-if="isAgreementOpen" />
      <DocumentsOferta v-else-if="isOfertaOpen" />
    </UiAppModal>
  </Transition>
</template>

<style lang="sass" scoped>
.checkbox-wrapper
    margin-bottom: 0px
    input[type="checkbox"]
        display: none
        &:checked + label::after
            transform: scale(1)
    label
        position: relative
        padding-left: 30px
        &::before
            content: ''
            position: absolute
            left: 0
            top: 3px
            width: 20px
            height: 20px
            border: 1px solid $primary
            border-radius: 8%
        &::after
            content: ''
            background: url('/checked.svg') no-repeat center
            width: 20px
            height: 24px
            color: inherit
            position: absolute
            top: -5px
            left: 3px
            transform: scale(0)
            transition: transform .1s
</style>
