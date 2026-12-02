// @ts-check
import withNuxt from './.nuxt/eslint.config.mjs'

export default withNuxt(
  {
    rules: {
      quotes: ['error', 'single'],
      semi: ['error', 'never'],
      // Vue 3 supports fragment roots; this Vue 2 rule is no longer applicable.
      'vue/no-multiple-template-root': 'off',
    },
  }
)
