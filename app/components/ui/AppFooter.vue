<script setup lang="ts">
const { t } = useArcanumLocale()
</script>

<template>
  <div class="py-4 opacity-50 mt-5">
    <p class="text-center text-xs mb-3">{{ t('aiNotice') }}</p>
    <ul class="flex items-center justify-center gap-2.5 mb-3 h-fit flex-wrap">
      <li class="footer-link">
        <NuxtLink to="/privacy-policy">
          {{ t('policy') }} <br>{{ t('privacy') }}
        </NuxtLink>
      </li>
      <li class="footer-link">
        <NuxtLink to="/oferta"> {{ t('offer') }} </NuxtLink>
      </li>
      <li class="footer-link">
        <NuxtLink to="/agreement">
          {{ t('consent') }} <br>{{ t('personalData') }}
        </NuxtLink>
      </li>
    </ul>
  </div>
</template>

<style lang="sass" scoped>
.footer-link
    text-decoration: none
    border-right: 1px solid #FFFFFF
    padding-right: 10px
    font-size: 12px
    text-align: center
    height: -webkit-fill-available
    display: flex
    align-items: center
    justify-content: center
    &:last-child
        border-right: none
    &:hover
        text-decoration: underline
</style>
