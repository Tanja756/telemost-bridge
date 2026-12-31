/**
 * Image understanding through Gemini's vision models.
 *
 * The sessions the bridge drives run text-only models: a picture from the chat
 * reaches the agent as nothing but a file path. One request to a vision model
 * turns it into a sentence the agent can act on, and the same module answers
 * questions about any local image the owner points at.
 */

import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'

const ENDPOINT = 'https://generativelanguage.googleapis.com/v1beta/models'

/** Longest description kept: a chat needs the gist, not an essay. */
export const MAX_CHARS = 600

/** Bigger files are refused rather than inlined: the request would be rejected. */
export const MAX_BYTES = 8 * 1024 * 1024

/** What the model is asked by default; a caller may replace it with its own question. */
export const DEFAULT_PROMPT =
  'Опиши, что на изображении: что это, какой текст видно, что происходит. ' +
  'Отметь, что в нём может зацепить, показаться забавным или странным. ' +
  'Коротко, без догадок о том, чего не видно.'

const MIME_BY_EXTENSION = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.bmp': 'image/bmp',
  '.heic': 'image/heic',
  '.heif': 'image/heif',
}

/** The media type Gemini needs for a path, or null when it is not a picture. */
export function imageMime(path) {
  return MIME_BY_EXTENSION[extname(String(path ?? '')).toLowerCase()] ?? null
}

/**
 * Describe one image file, or answer a question about it.
 *
 * The key travels in the `x-goog-api-key` header rather than the query string,
 * so it never lands in a URL that a log or proxy might keep.
 */
export async function describeImage({
  apiKey,
  path,
  model,
  prompt = DEFAULT_PROMPT,
  maxChars = MAX_CHARS,
  timeoutMs = 20_000,
  fetchImpl = fetch,
  readFileImpl = readFile,
}) {
  if (!apiKey) throw new Error('не задан ключ Google для распознавания изображений')
  const mimeType = imageMime(path)
  if (!mimeType) throw new Error(`не похоже на изображение: ${path}`)
  const bytes = await readFileImpl(path)
  if (bytes.length > MAX_BYTES) {
    throw new Error(`файл больше ${Math.round(MAX_BYTES / 1024 / 1024)} МБ — не отправляю на распознавание`)
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  let response
  try {
    response = await fetchImpl(`${ENDPOINT}/${encodeURIComponent(model)}:generateContent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': apiKey },
      body: JSON.stringify({
        contents: [
          {
            parts: [{ text: prompt }, { inlineData: { mimeType, data: bytes.toString('base64') } }],
          },
        ],
      }),
      signal: controller.signal,
    })
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`распознавание изображения не ответило за ${timeoutMs} мс`)
    }
    throw error
  } finally {
    clearTimeout(timer)
  }

  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    throw new Error(`распознавание изображения ответило HTTP ${response.status}: ${detail.slice(0, 200)}`)
  }

  const payload = await response.json()
  const parts = payload?.candidates?.[0]?.content?.parts ?? []
  for (const part of parts) {
    const text = typeof part?.text === 'string' ? part.text.trim() : ''
    if (text) return truncate(text, maxChars)
  }
  throw new Error('распознавание изображения не вернуло описание')
}

/** Keep a description short enough for a chat prompt. */
function truncate(text, maxChars) {
  const limit = Number(maxChars)
  if (!Number.isFinite(limit) || limit <= 0 || text.length <= limit) return text
  return `${text.slice(0, limit - 1).trimEnd()}…`
}
