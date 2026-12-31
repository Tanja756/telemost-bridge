import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  VOICE_MARK,
  attachmentBlock,
  formatDuration,
  inboundText,
  limitNote,
  quotePrefix,
  repliesToOther,
  replyTarget,
  voiceNotice,
  voicePendingTexts,
} from '../lib/inbound.js'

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

test('a downloaded attachment becomes its local path', () => {
  const message = {
    text: 'смотри смету',
    files: ['смета.pdf'],
    attachments: [{ name: 'смета.pdf', id: 'disk/aaa', size: 10, kind: 'file' }],
  }
  const paths = new Map([['disk/aaa', '/data/incoming/1/смета.pdf']])
  assert.equal(
    inboundText(message, paths),
    'смотри смету\n\n📎 /data/incoming/1/смета.pdf',
  )
})

test('an attachment without a local path is only named', () => {
  const message = {
    files: ['смета.pdf', 'фото.jpg'],
    attachments: [
      { name: 'смета.pdf', id: 'disk/aaa' },
      { name: 'фото.jpg', id: 'disk/bbb' },
    ],
  }
  const paths = new Map([['disk/aaa', '/data/1/a.pdf']])
  assert.equal(inboundText(message, paths), '📎 /data/1/a.pdf\n📎 фото.jpg')
})

test('a file-only message lists its paths one per line', () => {
  const message = {
    files: ['a.pdf', 'b.pdf'],
    attachments: [
      { name: 'a.pdf', id: 'disk/a' },
      { name: 'b.pdf', id: 'disk/b' },
    ],
  }
  const paths = { 'disk/a': '/in/a.pdf', 'disk/b': '/in/b.pdf' }
  assert.equal(inboundText(message, paths), '📎 /in/a.pdf\n📎 /in/b.pdf')
})

test('files without ids keep the comma form even when paths exist', () => {
  const paths = new Map([['disk/other', '/in/other.pdf']])
  assert.equal(inboundText({ files: ['a.pdf', 'b.pdf'] }, paths), '📎 a.pdf, b.pdf')
})

test('a message with neither files nor attachments has no 📎 block', () => {
  assert.equal(attachmentBlock({ text: 'привет' }), '')
  assert.equal(attachmentBlock({ attachments: [] }), '')
})

test('an attachment without a name falls back to a generic label', () => {
  const message = { attachments: [{ id: 'disk/zzz' }] }
  assert.equal(inboundText(message, new Map()), '📎 вложение')
})

test('an outgoing voice reply is recognised in both rendered forms', () => {
  assert.deepEqual(voicePendingTexts('Привет'), ['Привет', '🎤 Привет'])
  assert.deepEqual(voicePendingTexts(''), [])
  assert.deepEqual(voicePendingTexts(undefined), [])
})

test('the limit note names the hard limit and a target inside it', () => {
  const note = limitNote(600)
  assert.match(note, /600/)
  assert.match(note, /480/)
  assert.match(note, /озвучивается/)
  assert.match(note, /markdown/)

  // A limit below the usual target never asks for more than it allows.
  assert.match(limitNote(100), /100/)
  assert.doesNotMatch(limitNote(100), /120/)
})

test('a reply is attached only when one message was read', () => {
  const first = { chatId: '0/0/chat', tsMcs: 111 }
  assert.deepEqual(replyTarget([first]), first)
  assert.equal(replyTarget([]), null)
  assert.equal(replyTarget(undefined), null)
  // Несколько реплик в одном ходу — единого адресата нет.
  assert.equal(replyTarget([first, { chatId: '0/0/chat', tsMcs: 222 }]), null)
})

test('a reply to another person is left alone', () => {
  const me = 'self-guid'
  const other = 'other-guid'
  // Ответ человеку человеку — не к нам.
  assert.equal(repliesToOther({ reply_to: { author_guid: other } }, me), true)
  // Ответ на наше сообщение — к нам.
  assert.equal(repliesToOther({ reply_to: { author_guid: me } }, me), false)
  // Без цитаты — обычное сообщение, отвечаем.
  assert.equal(repliesToOther({}, me), false)
  // Не знаем свой guid — не молчим.
  assert.equal(repliesToOther({ reply_to: { author_guid: other } }, null), false)
})

test('a described picture carries the description next to its path', () => {
  const message = {
    text: 'Смотри',
    files: ['мем.png'],
    attachments: [{ id: 'disk/1', name: 'мем.png' }],
  }
  const paths = { 'disk/1': '/tmp/мем.png' }
  const described = { 'disk/1': 'Мем: годы 2013–2026 перечёркнуты, 2027 нет.' }

  const without = inboundText(message, paths)
  const with_ = inboundText(message, paths, described)

  assert.ok(without.includes('📎 /tmp/мем.png'))
  assert.ok(!without.includes('🖼'))
  assert.ok(with_.includes('📎 /tmp/мем.png\n🖼 Мем: годы 2013–2026 перечёркнуты, 2027 нет.'))
})

test('a picture with no description keeps just the path', () => {
  const message = { text: '', files: ['фото.jpg'], attachments: [{ id: 'disk/2', name: 'фото.jpg' }] }
  const text = inboundText(message, { 'disk/2': '/tmp/фото.jpg' }, new Map())
  assert.equal(text, '📎 /tmp/фото.jpg')
})

test('a picture sent without a word asks for a reaction, not a retelling', () => {
  const message = { text: '', files: ['мем.png'], attachments: [{ id: 'disk/3', name: 'мем.png' }] }
  const paths = { 'disk/3': '/tmp/мем.png' }
  const described = { 'disk/3': 'Мем: годы 2013–2026 перечёркнуты, 2027 нет.' }

  const withCue = inboundText(message, paths, described)
  const withCaption = inboundText({ ...message, text: 'Что тут написано?' }, paths, described)

  assert.ok(withCue.includes('Вопроса нет'))
  assert.ok(withCue.includes('Мем: годы'))
  // Подпись — это и есть задача, подсказка не нужна.
  assert.ok(!withCaption.includes('Вопроса нет'))
})
