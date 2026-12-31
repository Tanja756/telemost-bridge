import assert from 'node:assert/strict'
import { test } from 'node:test'

import { DEFAULT_PROMPT, MAX_BYTES, describeImage, imageMime } from '../lib/vision.js'

/** A fake fetch that records the request and answers with `payload`. */
function fakeFetch(payload, { ok = true, status = 200, text = '' } = {}) {
  const calls = []
  const impl = async (url, options) => {
    calls.push({ url, options, body: JSON.parse(options.body) })
    return {
      ok,
      status,
      json: async () => payload,
      text: async () => text,
    }
  }
  return { impl, calls }
}

const PICTURE = { readFileImpl: async () => Buffer.from('not-really-a-png') }

test('the media type comes from the extension', () => {
  assert.equal(imageMime('/tmp/a.PNG'), 'image/png')
  assert.equal(imageMime('/tmp/a.jpeg'), 'image/jpeg')
  assert.equal(imageMime('/tmp/a.webp'), 'image/webp')
  assert.equal(imageMime('/tmp/a.pdf'), null)
  assert.equal(imageMime(''), null)
})

test('a picture is sent inline and its description comes back', async () => {
  const { impl, calls } = fakeFetch({
    candidates: [{ content: { parts: [{ text: '  На картинке мем про 2027 год.  ' }] } }],
  })

  const about = await describeImage({
    apiKey: 'test-key',
    path: '/tmp/a.png',
    model: 'gemini-3.1-flash-lite',
    fetchImpl: impl,
    ...PICTURE,
  })

  assert.equal(about, 'На картинке мем про 2027 год.')
  assert.equal(calls.length, 1)
  const [call] = calls
  assert.match(call.url, /gemini-3\.1-flash-lite:generateContent$/)
  // Ключ едет в заголовке, а не в URL: иначе он попадёт в логи прокси.
  assert.equal(call.options.headers['x-goog-api-key'], 'test-key')
  assert.ok(!call.url.includes('test-key'))
  const [question, picture] = call.body.contents[0].parts
  assert.equal(question.text, DEFAULT_PROMPT)
  assert.equal(picture.inlineData.mimeType, 'image/png')
  assert.equal(Buffer.from(picture.inlineData.data, 'base64').toString(), 'not-really-a-png')
})

test('a caller may ask its own question instead of the default', async () => {
  const { impl, calls } = fakeFetch({ candidates: [{ content: { parts: [{ text: 'Да.' }] } }] })

  await describeImage({
    apiKey: 'k',
    path: '/tmp/a.jpg',
    model: 'm',
    prompt: 'Это график или фотография?',
    fetchImpl: impl,
    ...PICTURE,
  })

  assert.equal(calls[0].body.contents[0].parts[0].text, 'Это график или фотография?')
})

test('a long description is cut to the configured length', async () => {
  const long = 'а'.repeat(200)
  const { impl } = fakeFetch({ candidates: [{ content: { parts: [{ text: long }] } }] })

  const about = await describeImage({
    apiKey: 'k',
    path: '/tmp/a.png',
    model: 'm',
    maxChars: 20,
    fetchImpl: impl,
    ...PICTURE,
  })

  assert.equal(about.length, 20)
  assert.ok(about.endsWith('…'))
})

test('a file that is not a picture is refused before any request', async () => {
  const { impl, calls } = fakeFetch({})

  await assert.rejects(
    () => describeImage({ apiKey: 'k', path: '/tmp/a.pdf', model: 'm', fetchImpl: impl, ...PICTURE }),
    /не похоже на изображение/,
  )
  assert.equal(calls.length, 0)
})

test('an oversized file is refused before any request', async () => {
  const { impl, calls } = fakeFetch({})

  await assert.rejects(
    () =>
      describeImage({
        apiKey: 'k',
        path: '/tmp/a.png',
        model: 'm',
        fetchImpl: impl,
        readFileImpl: async () => Buffer.alloc(MAX_BYTES + 1),
      }),
    /больше/,
  )
  assert.equal(calls.length, 0)
})

test('a missing key is reported, not sent as an empty request', async () => {
  const { impl, calls } = fakeFetch({})

  await assert.rejects(
    () => describeImage({ apiKey: '', path: '/tmp/a.png', model: 'm', fetchImpl: impl, ...PICTURE }),
    /не задан ключ/,
  )
  assert.equal(calls.length, 0)
})

test('an HTTP failure surfaces the status and the body', async () => {
  const { impl } = fakeFetch({}, { ok: false, status: 429, text: 'quota exceeded' })

  await assert.rejects(
    () => describeImage({ apiKey: 'k', path: '/tmp/a.png', model: 'm', fetchImpl: impl, ...PICTURE }),
    /HTTP 429.*quota exceeded/s,
  )
})

test('a reply with no description is an error, not an empty answer', async () => {
  const { impl } = fakeFetch({ candidates: [{ content: { parts: [] } }] })

  await assert.rejects(
    () => describeImage({ apiKey: 'k', path: '/tmp/a.png', model: 'm', fetchImpl: impl, ...PICTURE }),
    /не вернуло описание/,
  )
})
