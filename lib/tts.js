/**
 * Speech synthesis through Gemini's TTS models.
 *
 * One request produces the whole clip, which is what a chat reply needs: the
 * streaming Live API would buy latency a messenger does not use. The answer is
 * 16-bit PCM inside a WAV container — `audio.js` turns that into the Ogg/Opus
 * the messenger accepts.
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
