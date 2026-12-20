import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { isImage, messageDir, prepare, safeName, uniqueName } from '../lib/media.js'

test('pictures are recognised by extension, case-insensitively', () => {
  for (const name of ['a.png', 'b.JPG', 'c.jpeg', 'd.gif', 'e.webp', 'f.BMP']) {
    assert.equal(isImage(name), true, name)
  }
  for (const name of ['a.pdf', 'b.txt', 'c.png.exe', 'd', '']) {
    assert.equal(isImage(name), false, name)
  }
})

test('a path is reduced to its last component', () => {
  assert.equal(safeName('/etc/passwd'), 'passwd')
  assert.equal(safeName('..\\..\\windows\\system32\\cmd.exe'), 'cmd.exe')
})

test('separators a Windows host rejects are replaced, dots cannot hide a file', () => {
  assert.equal(safeName('a<b>c:d"e|f?g*h'), 'a_b_c_d_e_f_g_h')
  assert.equal(safeName('.bashrc'), 'bashrc')
  assert.equal(safeName('смета\n.pdf'), 'смета_.pdf')
})

test('an over-long name keeps its extension', () => {
  const long = `${'x'.repeat(300)}.pdf`
  const result = safeName(long)
  assert.ok(result.length <= 120)
  assert.ok(result.endsWith('.pdf'), result)
})

test('an empty or unusable name falls back', () => {
  assert.equal(safeName(''), 'file')
  assert.equal(safeName('   '), 'file')
  assert.equal(safeName(null, 'вложение'), 'вложение')
})

test('a repeated name gains a counter before its extension', () => {
  const taken = new Set()
  assert.equal(uniqueName('смета.pdf', taken), 'смета.pdf')
  assert.equal(uniqueName('смета.pdf', taken), 'смета-2.pdf')
  assert.equal(uniqueName('смета.pdf', taken), 'смета-3.pdf')
  assert.equal(uniqueName('снимок', taken), 'снимок')
  assert.equal(uniqueName('снимок', taken), 'снимок-2')
})

test('one message gets its own directory, created on demand', () => {
  const root = mkdtempSync(join(tmpdir(), 'telemost-media-'))
  try {
    const dir = messageDir(root, 1797685437537224)
    assert.equal(dir, join(root, '1797685437537224'))
    assert.equal(existsSync(dir), false)

    const before = prepare(dir)
    assert.equal(existsSync(dir), true)
    assert.equal(before.size, 0)

    writeFileSync(join(dir, 'a.pdf'), 'x')
    // A second listing sees the entry the first one promised was absent.
    assert.equal(prepare(dir).has('a.pdf'), true)
    assert.equal(before.has('a.pdf'), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
