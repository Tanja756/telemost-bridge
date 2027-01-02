/**
 * Speech synthesis, either through Gemini or through a local server.
 *
 * One request produces the whole clip, which is what a chat reply needs: the
 * streaming Live API would buy latency a messenger does not use. The answer is
 * 16-bit PCM inside a WAV container — `audio.js` turns that into the Ogg/Opus
 * the messenger accepts.
 *
 * A local engine speaks the OpenAI-compatible `/v1/audio/speech` protocol, so
 * the rest of the voice path cannot tell which of the two produced the WAV.
 */

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models'

/** Longest text worth one clip; the voice bubble itself is capped by the messenger. */
export const MAX_TEXT = 5000

/**
 * Render `text` with one voice and return the WAV bytes.
 *
 * The key travels in the `x-goog-api-key` header rather than the query string,
 * so it never lands in a URL that a log or proxy might keep.
 */
export async function synthesize({
  apiKey,
  text,
  model,
  voice,
  timeoutMs = 30_000,
  fetchImpl = fetch,
}) {
  if (!apiKey) throw new Error('не задан ключ Google для синтеза речи')
  const phrase = String(text ?? '').trim()
  if (!phrase) throw new Error('нечего озвучивать: текст пуст')
  if (phrase.length > MAX_TEXT) {
    throw new Error(`текст длиннее ${MAX_TEXT} символов — синтез не поддержит`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [{ parts: [{ text: phrase }] }],
        generationConfig: {
          responseModalities: ['AUDIO'],
          speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: voice } } },
        },
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') throw new Error(`синтез речи не ответил за ${timeoutMs} мс`)
    throw error
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`синтез речи ответил HTTP ${response.status}: ${detail.slice(0, 200)}`)
  }

  const payload = await response.json()
  const parts = payload?.candidates?.[0]?.content?.parts ?? []
  for (const part of parts) {
    if (part?.inlineData?.data) return Buffer.from(part.inlineData.data, 'base64')
  }
  throw new Error('синтез речи не вернул аудио')
}

/**
 * Render `text` with a local OpenAI-compatible server and return the WAV bytes.
 *
 * The reply is a WAV body rather than a JSON envelope, which is exactly the
 * shape the Gemini path ends up handing over: re-encoding and the messenger
 * upload stay identical for both engines.
 */
export async function synthesizeLocal({
  url,
  text,
  voice,
  timeoutMs = 180_000,
  fetchImpl = fetch,
}) {
  if (!url) throw new Error('не задан адрес локального синтеза речи')
  const phrase = String(text ?? '').trim()
  if (!phrase) throw new Error('нечего озвучивать: текст пуст')
  if (phrase.length > MAX_TEXT) {
    throw new Error(`текст длиннее ${MAX_TEXT} символов — синтез не поддержит`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ input: phrase, voice, response_format: 'wav' }),
      signal: controller.signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`локальный синтез не ответил за ${timeoutMs} мс`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`локальный синтез ответил HTTP ${response.status}: ${detail.slice(0, 200)}`)
  }

  const audio = Buffer.from(await response.arrayBuffer())
  if (!audio.length) throw new Error('локальный синтез вернул пустой ответ')
  return audio
}
