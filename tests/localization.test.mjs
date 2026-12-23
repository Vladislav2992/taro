import assert from 'node:assert/strict'
import test from 'node:test'
import { readdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import sharp from 'sharp'
import { createJiti } from 'jiti'
import ru from '../shared/data/ui.ru.json' with { type: 'json' }
import pt from '../shared/data/ui.pt-BR.json' with { type: 'json' }
import deck from '../shared/data/cards.json' with { type: 'json' }
import layouts from '../shared/data/layouts.json' with { type: 'json' }
import library from '../server/utils/telegram-bot-notification-templates.json' with { type: 'json' }
import messages from '../server/utils/notifications.pt-BR.json' with { type: 'json' }

const jiti = createJiti(import.meta.url)
const { resolveLocale } = await jiti.import('../shared/utils/locale.ts')
const { localLayout, localCard, localizedDeck, localizedLayouts } = await jiti.import('../shared/utils/localized-catalog.ts')

test('saved locale wins, unsupported Telegram skips browser, absent Telegram uses browser', () => {
  assert.equal(resolveLocale('ru', 'pt'), 'ru')
  assert.equal(resolveLocale('pt-BR', 'ru'), 'pt-BR')
  for (const lang of ['pt', 'pt-BR', 'pt-PT']) assert.equal(resolveLocale(null, lang, 'ru', 'ru'), 'pt-BR')
  assert.equal(resolveLocale(null, 'ru-RU'), 'ru')
  assert.equal(resolveLocale(null, 'en', 'ru', 'pt-BR'), 'pt-BR')
  assert.equal(resolveLocale(null, null, 'ru'), 'ru')
  assert.equal(resolveLocale(null, null, 'fr', 'ru'), 'ru')
})

test('UI dictionaries match, including placeholders and all notification IDs', () => {
  assert.deepEqual(Object.keys(pt).sort(), Object.keys(ru).sort())
  for (const key of Object.keys(ru)) {
    assert.ok(pt[key].trim() && ru[key].trim())
    assert.deepEqual(pt[key].match(/\{\w+\}/g), ru[key].match(/\{\w+\}/g))
    assert.doesNotMatch(pt[key], /[а-яё]/i)
  }
  assert.deepEqual(Object.keys(messages).sort(), library.map(item => item.id).sort())
  for (const { text, buttonText } of Object.values(messages)) assert.ok(buttonText && text && [...text].length <= 140)
})

const folders = { ru: 'ru', 'pt-BR': 'pt' }

test('78 ordered IDs, unique slugs and two complete, decodable AVIF decks', async () => {
  assert.deepEqual(deck.map(c => c.id), Array.from({ length: 78 }, (_, i) => i))
  const names = deck.map(c => c.slug + '.avif').sort()
  assert.equal(new Set(names).size, 78)
  for (const [locale, folder] of Object.entries(folders)) {
    const dir = new URL('../public/cards/' + folder + '/', import.meta.url)
    assert.deepEqual((await readdir(dir)).filter(name => name.endsWith('.avif')).sort(), names)
    for (const [i, card] of localizedDeck(locale).entries()) {
      const { id, slug, suite, locales } = deck[i]
      assert.match(slug, /^[a-z0-9-]+$/)
      assert.deepEqual(Object.keys(locales).sort(), Object.keys(folders).sort())
      assert.deepEqual(card, { id, slug, suite, ...locales[locale], imageUrl: `/cards/${folder}/${slug}.avif` })
      for (const field of ['name', 'upright', 'reversed']) {
        assert.ok(card[field].trim())
        if (locale === 'pt-BR') assert.doesNotMatch(card[field], /[а-яё]/i)
      }
      const image = sharp(fileURLToPath(new URL('../public' + card.imageUrl, import.meta.url)))
      assert.equal((await image.metadata()).compression, 'av1')
      const { info } = await image.raw().toBuffer({ resolveWithObject: true })
      assert.ok(info.width > 0 && info.height > 0)
    }
  }
})

test('old drafts resolve by ID and preserve orientation when changing locales', () => {
  const old = { id: 0, imageUrl: '/cards/fool.avif', isReversed: true }
  const ptCard = localCard(old, 'pt-BR')
  assert.equal(ptCard.imageUrl, '/cards/pt/fool.avif')
  assert.equal(ptCard.name, 'O Louco')
  assert.deepEqual(localCard(ptCard, 'ru'), { ...localizedDeck('ru')[0], isReversed: true })
  assert.equal(old.imageUrl, '/cards/fool.avif')
})

test('layout translations keep all positions, geometry and IDs without type', () => {
  assert.equal(layouts.length, 10)
  for (const locale of Object.keys(folders)) {
    for (const [i, layout] of localizedLayouts(locale).entries()) {
      const source = layouts[i]
      assert.ok(!('type' in source))
      assert.equal(layout.id, source.id)
      assert.equal(layout.cardsCount, source.cardsCount)
      assert.ok(layout.name.trim() && layout.description.trim())
      assert.deepEqual(layout.positions, source.positions.map(({ labels, ...position }) => ({
        ...position, label: labels[locale],
      })))
      assert.ok(layout.positions.every(p => p.label.trim()))
      if (locale === 'pt-BR') assert.doesNotMatch(JSON.stringify(layout), /[а-яё]/i)
      assert.deepEqual(localLayout(localizedLayouts('ru')[i], locale), layout)
    }
  }
})

test('Russian system instructions request Portuguese output while user data is localized', async () => {
  const { interpretationInstructions, createTaroPrompt } = await jiti.import('../server/utils/deepseek.ts')
  const layout = localizedLayouts('pt-BR')[0]
  const instructions = interpretationInstructions(layout, 'pt-BR')
  assert.match(instructions, /бразильском португальском/)
  assert.doesNotMatch(instructions.replaceAll('você', '').replaceAll('Markdown', '').replaceAll('HTML', ''), /[a-z]/i)
  assert.equal(instructions.match(/^## /gm).length, 4)
  assert.match(interpretationInstructions(layout, 'ru'), /Отвечай на русском языке/)
  const data = JSON.parse(createTaroPrompt(localizedDeck('pt-BR').slice(0, 3), layout, '', 'pt-BR'))
  assert.equal(data.cards[0].name, 'O Louco')
  assert.equal(data.cards[0].position, 'Passado')
})
