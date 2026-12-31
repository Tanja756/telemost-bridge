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
 *
 * `paths` maps an attachment id to the local file it was downloaded to, when
 * the bridge managed to fetch it; without it a file is only named.
 */
export function inboundText(message, paths, described) {
  if (!message || message.system || message.deleted) return null

  let text = typeof message.text === 'string' ? message.text.trim() : ''
  const files = attachmentBlock(message, paths, described, { caption: Boolean(text) })
  if (!text) {
    if (message.voice) text = voiceNotice(message.voice)
    else if (files) text = files
    else return null
  } else if (files && !text.includes('📎')) {
    text = `${text}\n\n${files}`
  }

  const quoted = quotePrefix(message)
  if (quoted) text = `${quoted}\n\n${text}`
  return text
}

/**
 * The `📎` lines for a message's attachments, or an empty string when it has
 * none.
 *
 * Without a local path — the download failed, or the reader is too old to
 * report attachment ids — the names collapse onto one line, which is all a
 * text-only transport can show. With paths every file gets its own line, so the
 * agent can open it.
 */
export function attachmentBlock(message, paths, described, { caption = false } = {}) {
  const names = Array.isArray(message?.files) ? message.files : []
  const attachments = Array.isArray(message?.attachments) ? message.attachments : []
  // No ids at all means nothing could be downloaded, whatever the names are.
  if (!attachments.length) return names.length ? `📎 ${names.join(', ')}` : ''

  const local = paths instanceof Map ? paths : new Map(Object.entries(paths ?? {}))
  if (!local.size) {
    const listed = names.length ? names : attachments.map((item) => item?.name ?? 'вложение')
    return `📎 ${listed.join(', ')}`
  }

  const lines = []
  const used = new Set()
  const shots = described instanceof Map ? described : new Map(Object.entries(described ?? {}))
  for (const [index, attachment] of attachments.entries()) {
    const name = attachment?.name ?? names[index] ?? 'вложение'
    const path = local.get(attachment?.id)
    used.add(name)
    if (!path) {
      lines.push(`📎 ${name}`)
      continue
    }
    // A picture the agent cannot open is worth a sentence about it.
    const about = shots.get(attachment?.id)
    if (!about) {
      lines.push(`📎 ${path}`)
      continue
    }
    // A picture sent without a word is a picture to react to, not a task.
    const cue = caption ? '' : '\n(Вопроса нет — отреагируй на картинку, а не пересказывай её.)'
    lines.push(`📎 ${path}\n🖼 ${about}${cue}`)
  }
  // Names without a matching attachment entry — an older reader — keep a line.
  for (const name of names) if (!used.has(name)) lines.push(`📎 ${name}`)
  return lines.join('\n')
}

/** The mark `telemost-reader` puts before a voice transcript. */
export const VOICE_MARK = '🎤'

/**
 * Which message an answer may be attached to.
 *
 * One message read, one answer — that is a reply. Several messages folded into
 * the same turn have no single original, so the answer stands on its own.
 */
export function replyTarget(origins) {
  return Array.isArray(origins) && origins.length === 1 ? origins[0] : null
}

/**
 * Whether a message quotes somebody who is not the bridge.
 *
 * People talk to each other in the group too, and an answer to one of them is
 * not addressed to us — the bot stays out of it. An answer to the bridge's own
 * message is addressed to us, and a message with no quote at all is fair game.
 *
 * Without a known identity of our own the bridge cannot tell whose message is
 * quoted, and answers as before rather than going silent.
 */
export function repliesToOther(message, selfGuid) {
  const quote = message?.reply_to
  if (!quote || !selfGuid) return false
  return quote.author_guid !== selfGuid
}

/**
 * The texts one outgoing voice reply can return as.
 *
 * The poller renders what we sent exactly as it renders any voice message —
 * with the 🎤 mark — and it can see the message before the push reply reaches
 * us, so the outbound text window has to cover both forms or the reply comes
 * back as a fresh turn.
 */
export function voicePendingTexts(text) {
  const phrase = String(text ?? '')
  return phrase ? [phrase, `${VOICE_MARK} ${phrase}`] : []
}

/**
 * The one-line budget a conversation is told about.
 *
 * The persona asks for short answers, but the number that actually decides
 * whether an answer is spoken or typed lives in the bridge's configuration.
 * Stating it here keeps the two from drifting apart: an answer longer than the
 * limit is sent as text, so the session is told the limit and a target inside it.
 */
export function limitNote(limit) {
  const hard = Math.round(Number(limit))
  const target = Math.min(hard, Math.max(120, Math.floor(hard * 0.8)))
  return (
    `[настройка моста: ответ озвучивается, только если он короче ${hard} символов; ` +
    `целься примерно в ${target}. Без markdown — он попадёт в расшифровку голосового.]`
  )
}

/** A readable stand-in for a voice message the messenger did not transcribe. */
export function voiceNotice(voice) {
  const ms = Number(voice?.duration_ms)
  const duration = Number.isFinite(ms) && ms > 0 ? ` ${formatDuration(ms)}` : ''
  return `${VOICE_MARK} Голосовое сообщение${duration} без расшифровки`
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
