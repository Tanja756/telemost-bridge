import assert from 'node:assert/strict'
import { test } from 'node:test'

import { wavInfo, waveformEnvelope } from '../lib/audio.js'

/** A minimal 16-bit PCM WAV, the container the speech synthesis returns. */
function makeWav(samples, { sampleRate = 24_000, channels = 1 } = {}) {
  const data = Buffer.alloc(samples.length * 2)
  samples.forEach((value, index) => data.writeInt16LE(value, index * 2))
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + data.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(data.length, 40)
  return Buffer.concat([header, data])
}

test('a WAV header yields format, sample window and duration', () => {
  const wav = makeWav(new Array(24_000).fill(1000))
  const info = wavInfo(wav)
  assert.equal(info.sampleRate, 24_000)
  assert.equal(info.channels, 1)
  assert.equal(info.bitsPerSample, 16)
  assert.equal(info.dataOffset, 44)
  assert.equal(info.dataLength, 48_000)
  assert.equal(info.durationMs, 1000)
})

test('something that is not a WAV is refused, not guessed at', () => {
  assert.throws(() => wavInfo(Buffer.from('OggS............')), /RIFF/)
  const truncated = makeWav([1, 2, 3]).subarray(0, 20)
  assert.throws(() => wavInfo(truncated), /RIFF/)
})

test('a non-16-bit WAV is refused', () => {
  const wav = makeWav([1, 2, 3])
  wav.writeUInt16LE(8, 34) // bitsPerSample
  assert.throws(() => wavInfo(wav), /16-битный/)
})

test('the envelope is 100 bytes of base64, as the messenger sends', () => {
  const wav = makeWav(new Array(1000).fill(5000))
  const encoded = waveformEnvelope(wav, wavInfo(wav))
  assert.match(encoded, /^[A-Za-z0-9+/]+={0,2}$/)
  const raw = Buffer.from(encoded, 'base64')
  assert.equal(raw.length, 100)
  // The captured traffic carries exactly this shape: 136 characters for 100 bytes.
  assert.equal(encoded.length, 136)
})

test('a steady tone fills every point, silence zeroes them', () => {
  const loud = waveformEnvelope(makeWav(new Array(1000).fill(20_000)), wavInfo(makeWav(new Array(1000).fill(20_000))))
  assert.deepEqual([...Buffer.from(loud, 'base64')], new Array(100).fill(255))

  const silent = makeWav(new Array(1000).fill(0))
  assert.deepEqual([...Buffer.from(waveformEnvelope(silent, wavInfo(silent)), 'base64')], new Array(100).fill(0))
})

test('the envelope follows the loudness regardless of the absolute level', () => {
  // A quiet first half and a loud second half must differ by the same slope at
  // any overall gain, because the shape is normalized to the loudest slice.
  const samples = [...new Array(1000).fill(100), ...new Array(1000).fill(10_000)]
  const wave = makeWav(samples)
  const points = [...Buffer.from(waveformEnvelope(wave, wavInfo(wave)), 'base64')]
  assert.ok(points[0] < 20, `тихая часть должна быть почти нулевой: ${points[0]}`)
  assert.equal(points[99], 255)
  assert.ok(points[10] < points[90], `${points[10]} < ${points[90]}`)
})

test('a negative sample counts by its magnitude', () => {
  const wave = makeWav(new Array(500).fill(-30_000))
  const points = [...Buffer.from(waveformEnvelope(wave, wavInfo(wave)), 'base64')]
  assert.equal(Math.max(...points), 255)
})
