<script setup lang="ts">
defineProps<{ message?: string }>()

const angles = [-135, -90, -45, 0, 45, 90, 135, 180]
const star = 'M13 12.09C13.409 15.906 15.001 18.499 20.41 19.5C16.594 19.909 13.409 23.094 13 26.91C12.591 23.094 9.406 19.909 5.59 19.5C9.406 19.091 12.591 15.906 13 12.09Z'
</script>

<template>
  <div class="loader" role="status">
    <span class="sr-only">{{ message }}</span>
    <div class="loader-ring" aria-hidden="true">
      <svg
        v-for="angle in angles"
        :key="angle"
        class="loader-card"
        :style="{ '--card-angle': angle + 'deg' }"
        width="26"
        height="39"
        viewBox="0 0 26 39"
        fill="none"
      >
        <rect width="26" height="39" rx="6" fill="#604A4F" />
        <rect x=".5" y=".5" width="25" height="38" rx="5.5" stroke="white" stroke-opacity=".5" />
        <path :d="star" stroke="white" stroke-opacity=".5" />
      </svg>
    </div>
  </div>
</template>

<style lang="sass" scoped>
$cycle: 5050ms

.loader
  position: fixed
  inset: 0
  z-index: 100
  background: rgb(67 58 64 / .8)
  display: grid
  place-items: center

.loader-ring
  display: grid
  animation: turn $cycle ease-out infinite

.loader-card
  grid-area: 1 / 1
  animation: open-and-close $cycle ease-out infinite

@keyframes open-and-close
  0%, .198%, 60%, 100%
    transform: rotate(0deg) translateY(0)
  20%, 40.198%
    transform: rotate(var(--card-angle)) translateY(-19px)

@keyframes turn
  0%, 20.198%
    transform: rotate(0deg)
  40%, 100%
    transform: rotate(180deg)

@media (prefers-reduced-motion: reduce)
  .loader-ring, .loader-card
    animation: none
</style>
