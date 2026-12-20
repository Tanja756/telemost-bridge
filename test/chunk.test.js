import assert from 'node:assert/strict'
import { test } from 'node:test'

import { prefixBody, splitForMessenger } from '../lib/chunk.js'

test('short text stays one part', () => {
  assert.deepEqual(splitForMessenger('привет', 3800), ['привет'])
})

test('empty text yields no parts', () => {
  assert.deepEqual(splitForMessenger('   \n\n ', 3800), [])
})

test('long text is split within the limit', () => {
  const text = Array.from({ length: 40 }, (_, i) => `Абзац номер ${i} ${'слово '.repeat(20)}`).join('\n\n')
  const parts = splitForMessenger(text, 1000)
  assert.ok(parts.length > 1)
  for (const part of parts) assert.ok(part.length <= 1000, `part too long: ${part.length}`)
  assert.equal(parts.join('\n\n').replace(/\s+/g, ' ').trim(), text.replace(/\s+/g, ' ').trim())
})

test('a single unbreakable run is hard-cut', () => {
  const parts = splitForMessenger('x'.repeat(2500), 1000)
  assert.deepEqual(parts.map((part) => part.length), [1000, 1000, 500])
})

test('paragraph boundaries are preferred', () => {
  const first = 'a'.repeat(600)
  const second = 'b'.repeat(600)
  const parts = splitForMessenger(`${first}\n\n${second}`, 1000)
  assert.deepEqual(parts, [first, second])
})

test('the reply marker goes in front of every outgoing message', () => {
  assert.equal(prefixBody('Ответ', '🤖'), '🤖 Ответ')
  assert.equal(prefixBody('[1/3]\nОтвет', '🤖'), '🤖 [1/3]\nОтвет')
  assert.equal(prefixBody('Ответ', '  🤖  '), '🤖 Ответ')
})

test('an empty or missing reply marker leaves the message alone', () => {
  assert.equal(prefixBody('Ответ', ''), 'Ответ')
  assert.equal(prefixBody('Ответ', '   '), 'Ответ')
  assert.equal(prefixBody('Ответ', undefined), 'Ответ')
})
