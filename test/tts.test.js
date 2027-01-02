import assert from 'node:assert/strict'
import { test } from 'node:test'

import { synthesizeLocal } from '../lib/tts.js'

/** A fake fetch that records the request and answers with `body`. */
function fakeFetch(body, { ok = true, status = 200, text = '' } = {}) {
  const calls = []
  const impl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) })
    return {
      ok,
      status,
      arrayBuffer: async () => body,
      text: async () => text,
    }
  }
  return { impl, calls }
}

const WAV = new Uint8Array([82, 73, 70, 70, 0, 0, 0, 0]).buffer

test('a local engine gets the OpenAI speech shape and answers with a WAV', async () => {
  const { impl, calls } = fakeFetch(WAV)

  const audio = await synthesizeLocal({
    url: 'http://192.168.88.251:8091/v1/audio/speech',
    text: '  Привет, Сергей!  ',
    voice: 'ryan',
    fetchImpl: impl,
  })

  assert.equal(calls.length, 1)
  const [call] = calls
  assert.equal(call.url, 'http://192.168.88.251:8091/v1/audio/speech')
  assert.equal(call.options.method, 'POST')
  assert.deepEqual(call.body, { input: 'Привет, Сергей!', voice: 'ryan', response_format: 'wav' })
  assert.equal(Buffer.from(audio).length, 8)
})

test('a local engine without an address is refused before any request', async () => {
  const { impl, calls } = fakeFetch(WAV)
  await assert.rejects(
    () => synthesizeLocal({ url: '', text: 'привет', voice: 'ryan', fetchImpl: impl }),
    /не задан адрес/,
  )
  assert.equal(calls.length, 0)
})

test('empty text is not sent to a local engine', async () => {
  const { impl, calls } = fakeFetch(WAV)
  await assert.rejects(
    () => synthesizeLocal({ url: 'http://x/', text: '   ', voice: 'ryan', fetchImpl: impl }),
    /текст пуст/,
  )
  assert.equal(calls.length, 0)
})

test('a local engine failure carries the server detail', async () => {
  const { impl } = fakeFetch(WAV, { ok: false, status: 503, text: 'model is loading' })
  await assert.rejects(
    () => synthesizeLocal({ url: 'http://x/', text: 'привет', voice: 'ryan', fetchImpl: impl }),
    /HTTP 503: model is loading/,
  )
})

test('an empty body from a local engine is an error, not silence', async () => {
  const { impl } = fakeFetch(new ArrayBuffer(0))
  await assert.rejects(
    () => synthesizeLocal({ url: 'http://x/', text: 'привет', voice: 'ryan', fetchImpl: impl }),
    /вернул пустой ответ/,
  )
})
