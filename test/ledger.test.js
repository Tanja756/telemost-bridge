import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { Ledger } from '../lib/ledger.js'

function withFile(run) {
  const dir = mkdtempSync(join(tmpdir(), 'telemost-ledger-'))
  try {
    return run(join(dir, 'ledger.json'))
  } finally {
    rmSync(dir, { force: true, recursive: true })
  }
}

test('a remembered timestamp is recognised and survives reload', () => {
  withFile((file) => {
    const ledger = new Ledger(file)
    assert.equal(ledger.hasSent('chat', 123), false)
    ledger.rememberSent('chat', 123)
    ledger.save()
    assert.equal(ledger.hasSent('chat', 123), true)

    const reloaded = new Ledger(file)
    assert.equal(reloaded.hasSent('chat', 123), true)
    assert.equal(reloaded.hasSent('chat', 124), false)
    assert.equal(reloaded.hasSent('other', 123), false)
  })
})

test('the text window drops our own echo and expires', () => {
  withFile((file) => {
    const ledger = new Ledger(file, { textWindowMs: 60_000 })
    ledger.notePending('chat', 'Ответ агента')
    assert.equal(ledger.isPending('chat', 'Ответ агента'), true)
    assert.equal(ledger.isPending('chat', '  Ответ агента  '), true)
    assert.equal(ledger.isPending('chat', 'Другой текст'), false)
    assert.equal(ledger.isPending('other', 'Ответ агента'), false)
  })
})

test('an expired window entry is ignored', () => {
  withFile((file) => {
    const ledger = new Ledger(file, { textWindowMs: -1 })
    ledger.notePending('chat', 'текст')
    assert.equal(ledger.isPending('chat', 'текст'), false)
  })
})

test('a corrupt ledger file starts empty instead of throwing', () => {
  withFile((file) => {
    writeFileSync(file, '{not json at all')
    const ledger = new Ledger(file)
    assert.equal(ledger.sent.size, 0)
    assert.equal(ledger.pending.size, 0)
    ledger.rememberSent('chat', 5)
    ledger.save()
    assert.equal(new Ledger(file).hasSent('chat', 5), true)
  })
})

test('an uploaded voice clip is recognised by its file id and survives reload', () => {
  withFile((file) => {
    const ledger = new Ledger(file)
    assert.equal(ledger.hasVoiceFile('file/abc'), false)
    ledger.rememberVoiceFile('file/abc')
    ledger.rememberVoiceFile('') // пустой id не запоминается
    ledger.save()

    assert.equal(ledger.hasVoiceFile('file/abc'), true)
    assert.equal(ledger.hasVoiceFile(' file/abc '), true)
    assert.equal(ledger.hasVoiceFile('file/other'), false)
    assert.equal(ledger.hasVoiceFile(''), false)

    const reloaded = new Ledger(file)
    assert.equal(reloaded.hasVoiceFile('file/abc'), true)
    assert.equal(reloaded.hasVoiceFile('file/other'), false)
  })
})
