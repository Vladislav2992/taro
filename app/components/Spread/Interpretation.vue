<script setup lang="ts">
import { renderReadingMarkdown } from '../../utils/reading-markdown'

interface IInterpretationProps {
  content: string
}
const props = defineProps<IInterpretationProps>()

const html = computed(() => renderReadingMarkdown(props.content))
</script>

<template>
    <!-- eslint-disable-next-line vue/no-v-html -- MarkdownIt escapes raw HTML. -->
    <div class="interpretation py-10" v-html="html" />
</template>

<style lang="sass">
.interpretation
    overflow-wrap: anywhere
    hr
        height: 12px !important
        color: transparent
    p,
    ul,
    ol
        margin-bottom: 12px
    h3, h4 
        margin-bottom: 15px
</style>
