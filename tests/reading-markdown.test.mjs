import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'

const { renderReadingMarkdown } = await createJiti(import.meta.url).import('../app/utils/reading-markdown.ts')

test('reading Markdown escapes raw HTML and blocks unsafe links and unsolicited image requests', () => {
  const html = renderReadingMarkdown([
    '# Reading',
    '**Card** and [normal link](https://example.test/reading)',
    '<img src="https://example.test/raw" onerror="alert(1)">',
    '![remote image](https://example.test/pixel)',
    '[script link](javascript:alert%281%29)',
    '[data link](data:text/html;base64,PHNjcmlwdD4=)',
  ].join('\n\n'))
  assert.match(html, /<h1>Reading<\/h1>/)
  assert.match(html, /<strong>Card<\/strong>/)
  assert.match(html, /href="https:\/\/example\.test\/reading"/)
  assert.match(html, /&lt;img/)
  assert.doesNotMatch(html, /<img\b|href="(?:javascript:|data:)|<script\b/i)
})
