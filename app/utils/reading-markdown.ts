import MarkdownIt from 'markdown-it'

// Interpretations can contain text controlled by a user or the model.
const markdown = new MarkdownIt({ html: false, linkify: false, typographer: false }).disable('image')

export function renderReadingMarkdown(text: string) {
  return markdown.render(text)
}
