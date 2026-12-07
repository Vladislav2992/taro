import assert from 'node:assert/strict'
import test from 'node:test'
import { createJiti } from 'jiti'
import deck from '../app/stores/cards.json' with { type: 'json' }

const jiti = createJiti(import.meta.url, { fsCache: false })
const { layouts, findLayout } = await jiti.import('../shared/data/layout-catalog.ts')
const { resolveReadingSelection } = await jiti.import('../server/utils/reading-catalog.ts')

test('local layouts have unique IDs, valid card counts and ordered display positions', () => {
  assert.ok(Array.isArray(layouts) && layouts.length > 0)
  assert.equal(new Set(layouts.map(({ id }) => id)).size, layouts.length)

  for (const layout of layouts) {
    assert.match(layout.id, /^[a-z0-9_-]+$/)
    assert.equal(findLayout(layout.id), layout)
    for (const field of ['name', 'description']) {
      assert.ok(typeof layout[field] === 'string' && layout[field].trim(), `${layout.id}: ${field}`)
    }
    assert.ok(['free', 'paid'].includes(layout.type), layout.id)
    assert.ok(Number.isInteger(layout.cardsCount) && layout.cardsCount > 0 && layout.cardsCount <= deck.length, layout.id)
    assert.equal(layout.positions.length, layout.cardsCount, layout.id)

    for (const [offset, position] of layout.positions.entries()) {
      assert.equal(position.index, offset + 1, layout.id)
      assert.ok(typeof position.label === 'string' && position.label.trim(), layout.id)
      for (const coordinate of [position.x, position.y]) {
        assert.ok(Number.isFinite(coordinate) && coordinate >= 0 && coordinate <= 100, layout.id)
      }
      if ('rotation' in position) assert.ok(Number.isFinite(position.rotation), layout.id)
    }
  }
  assert.equal(findLayout('unknown'), undefined)
})

test('generating a reading uses catalog metadata and validates the ordered selection', () => {
  const selected = [{ id: 2, name: 'Injected name', isReversed: true }, { id: 0 }, { id: 1 }]
  const reading = resolveReadingSelection('three_cards', selected)
  assert.equal(reading.layout, findLayout('three_cards'))
  assert.deepEqual(reading.cards.map(({ id }) => id), [2, 0, 1])
  assert.equal(reading.cards[0].name, deck.find(({ id }) => id === 2).name)
  assert.equal(reading.cards[0].isReversed, true)
  assert.equal(resolveReadingSelection('unknown', selected), undefined)
  assert.equal(resolveReadingSelection('three_cards', selected.slice(1)), undefined)
  for (const invalid of [{ id: -1 }, { id: 2 }, { id: 1, isReversed: 'true' }, null]) {
    assert.equal(resolveReadingSelection('three_cards', [...selected.slice(0, 2), invalid]), undefined)
  }
})
