/**
 * Audio helpers for voice replies: reading the WAV the TTS returns, building
 * the amplitude envelope the messenger draws, and re-encoding to Ogg/Opus.
 *
 * The messenger wants Ogg/Opus (the web client's own recordings carry `OggS`
 * and `OpusHead`), while Gemini speech synthesis answers with 16-bit PCM in a
 * WAV container, so one `ffmpeg` pass sits between them.
 */

import { runCommand } from './util.js'

/**
 * Read a RIFF/WAVE header: format, where the samples start, and how long the
 * clip is. Only the layout the TTS produces is accepted, and a file that is not
 * PCM is refused instead of being guessed at.
 */
export function wavInfo(buffer) {
  if (buffer.length < 44 || buffer.toString('ascii', 0, 4) !== 'RIFF') {
    throw new Error('не WAV: нет заголовка RIFF')
  }
  if (buffer.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('не WAV: нет формата WAVE')
  }

  let format = null
  let dataOffset = -1
  let dataLength = 0
  let offset = 12
  while (offset + 8 <= buffer.length) {
    const id = buffer.toString('ascii', offset, offset + 4)
    const size = buffer.readUInt32LE(offset + 4)
    const body = offset + 8
    if (id === 'fmt ') {
      format = {
        channels: buffer.readUInt16LE(body + 2),
        sampleRate: buffer.readUInt32LE(body + 4),
        bitsPerSample: buffer.readUInt16LE(body + 14),
      }
    } else if (id === 'data') {
      dataOffset = body
      dataLength = Math.min(size, buffer.length - body)
      break
    }
    // Chunks are word-aligned: an odd size is followed by a pad byte.
    offset = body + size + (size % 2)
  }

  if (!format || dataOffset < 0) throw new Error('в WAV нет блока fmt или data')
  if (format.bitsPerSample !== 16) {
    throw new Error(`ожидался 16-битный PCM, получено ${format.bitsPerSample} бит`)
  }
  const bytesPerSecond = format.sampleRate * format.channels * 2
  return {
    ...format,
    dataOffset,
    dataLength,
    durationMs: Math.round((dataLength / bytesPerSecond) * 1000),
  }
}

/**
 * The `Waveform` the client sends: exactly `points` unsigned bytes, each the
 * loudest sample of its slice of the clip, scaled so the loudest slice reaches
 * 255. The captured traffic carries the same shape — 100 bytes, base64, values
 * 0..255 — so a player can draw the bubble.
 */
export function waveformEnvelope(buffer, info, points = 100) {
  const { dataOffset, dataLength } = info
  const samples = Math.floor(dataLength / 2)
  if (!samples) return Buffer.alloc(points).toString('base64')

  // One slice per point; a very short clip repeats the last slice rather than
  // leaving trailing zeros, so the bubble never looks half-empty.
  const perPoint = Math.max(1, Math.round(samples / points))
  const peaks = new Array(points).fill(0)
  for (let index = 0; index < samples; index += 1) {
    const magnitude = Math.abs(buffer.readInt16LE(dataOffset + index * 2))
    const point = Math.min(points - 1, Math.floor(index / perPoint))
    if (magnitude > peaks[point]) peaks[point] = magnitude
  }

  const loudest = Math.max(...peaks, 1)
  const out = Buffer.alloc(points)
  for (let index = 0; index < points; index += 1) {
    out[index] = Math.round((peaks[index] / loudest) * 255)
  }
  return out.toString('base64')
}

/** Re-encode a WAV file as Ogg/Opus, the container the messenger accepts. */
export async function toOggOpus(wavPath, oggPath, { ffmpeg = 'ffmpeg', timeoutMs = 60_000 } = {}) {
  await runCommand(
    ffmpeg,
    ['-v', 'error', '-y', '-i', wavPath, '-c:a', 'libopus', '-b:a', '32k', '-ar', '48000', '-ac', '1', oggPath],
    { timeoutMs },
  )
  return oggPath
}
