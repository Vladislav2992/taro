<script setup lang="ts">
import MarkdownIt from 'markdown-it'

interface IInterpretationProps {
  content: string
}
const props = defineProps<IInterpretationProps>()

const md = new MarkdownIt({ html: false })
const html = computed(() => md.render(props.content))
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
