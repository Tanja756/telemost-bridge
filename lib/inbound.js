/**
 * Turning one polled chat message into the text a session should receive.
 *
 * Kept apart from the bridge so the voice, attachment and quote rules are a
 * pure function and can be tested without a harness.
 */

/**
 * The prompt text for one inbound message, or `null` when the message carries
 * nothing worth a turn (a system event, a deletion, or an empty payload).
 *
 * A voice message arrives with its speech-to-text transcript already merged
 * into `text` by `telemost-reader`, prefixed with the 🎤 mark; a voice clip the
 * messenger could not transcribe becomes a short notice instead, so the session
 * still learns that something was said rather than silently seeing nothing.
 */
export function inboundText(message) {
  if (!message || message.system || message.deleted) return null

  let text = typeof message.text === 'string' ? message.text.trim() : ''
  if (!text) {
    if (message.voice) text = voiceNotice(message.voice)
    else if (message.files?.length) text = `📎 ${message.files.join(', ')}`
    else return null
  } else if (message.files?.length && !text.includes('📎')) {
    text = `${text}\n\n📎 ${message.files.join(', ')}`
  }

  const quoted = quotePrefix(message)
  if (quoted) text = `${quoted}\n\n${text}`
  return text
}

/** A readable stand-in for a voice message the messenger did not transcribe. */
export function voiceNotice(voice) {
  const ms = Number(voice?.duration_ms)
  const duration = Number.isFinite(ms) && ms > 0 ? ` ${formatDuration(ms)}` : ''
  return `🎤 Голосовое сообщение${duration} без расшифровки`
}

/** `m:ss` or `h:mm:ss`, matching how the reader labels voice durations. */
export function formatDuration(ms) {
  const total = Math.round(ms / 1000)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  const pad = (value) => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(seconds)}` : `${minutes}:${pad(seconds)}`
}

/** The quoted message a reply answers, as a `>` block the model reads as context. */
export function quotePrefix(message) {
  const quote = message?.reply_to
  if (!quote?.text) return ''
  const author = quote.author ? `${quote.author}: ` : ''
  const text = String(quote.text).split('\n').slice(0, 6).join('\n')
  return `> ${author}${text}`
}
