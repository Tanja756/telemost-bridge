import assert from 'node:assert/strict'
import { test } from 'node:test'

import { formatDuration, inboundText, quotePrefix, voiceNotice } from '../lib/inbound.js'

test('typed text passes through', () => {
  assert.equal(inboundText({ text: '  привет  ' }), 'привет')
})

test('a voice transcript keeps the 🎤 mark from the reader', () => {
  const message = {
    text: '🎤 Ну скажи, сколько будет 2 + 2?',
    voice: { duration_ms: 3200, recognized: true },
  }
  assert.equal(inboundText(message), '🎤 Ну скажи, сколько будет 2 + 2?')
})

test('a voice without a transcript becomes a notice with its duration', () => {
  assert.equal(
    inboundText({ voice: { duration_ms: 5100, recognized: true } }),
    '🎤 Голосовое сообщение 0:05 без расшифровки',
  )
})

test('a voice without a duration still becomes a notice', () => {
  assert.equal(
    inboundText({ voice: { recognized: true } }),
    '🎤 Голосовое сообщение без расшифровки',
  )
})

test('a file-only message is named', () => {
  assert.equal(inboundText({ files: ['смета.pdf', 'фото.jpg'] }), '📎 смета.pdf, фото.jpg')
})

test('attachments are appended to the text once', () => {
  assert.equal(inboundText({ text: 'вот файлы', files: ['a.pdf'] }), 'вот файлы\n\n📎 a.pdf')
  assert.equal(inboundText({ text: 'вот 📎 a.pdf', files: ['a.pdf'] }), 'вот 📎 a.pdf')
})

test('a quoted message becomes a `>` block', () => {
  const message = {
    text: 'согласен',
    reply_to: { author: 'Иван', text: 'выкатываем в пятницу?' },
  }
  assert.equal(inboundText(message), '> Иван: выкатываем в пятницу?\n\nсогласен')
})

test('a quoted voice keeps its own mark inside the quote', () => {
  const message = {
    text: 'да, это оно',
    reply_to: { author: 'Иван', text: '🎤 Заявку создал магазин' },
  }
  assert.equal(inboundText(message), '> Иван: 🎤 Заявку создал магазин\n\nда, это оно')
})

test('system, deleted and empty messages yield nothing', () => {
  assert.equal(inboundText({ system: true, text: 'added Иван' }), null)
  assert.equal(inboundText({ deleted: true, text: 'было тут' }), null)
  assert.equal(inboundText({ text: '   ' }), null)
  assert.equal(inboundText({}), null)
  assert.equal(inboundText(null), null)
})

test('durations render as m:ss and h:mm:ss', () => {
  assert.equal(formatDuration(5_100), '0:05')
  assert.equal(formatDuration(62_000), '1:02')
  assert.equal(formatDuration(3_723_000), '1:02:03')
})

test('voiceNotice tolerates a missing voice block', () => {
  assert.equal(voiceNotice(undefined), '🎤 Голосовое сообщение без расшифровки')
})

test('a quote without text is ignored', () => {
  assert.equal(quotePrefix({ reply_to: { author: 'Иван' } }), '')
  assert.equal(quotePrefix({}), '')
})
