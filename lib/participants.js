/**
 * Who wrote a message, and which conversation should answer it.
 *
 * The bot posts from the owner's own account, so author identity is the only
 * way to tell people apart: messages from the owner belong to the main session,
 * everyone else gets a conversation of their own. Kept pure so the routing can
 * be tested without a harness.
 */

/** The owner's session id suffix is configured; guests get a derived one. */
export function participantOf(message, ownerGuid) {
  const guid = typeof message?.author_guid === 'string' ? message.author_guid.trim() : ''
  const name = typeof message?.author === 'string' ? message.author.trim() : ''
  // Unknown owner identity is treated as "this is the owner": without it every
  // stranger would otherwise mint a session, so the safe default is one voice.
  const isOwner = !ownerGuid || !guid || guid === ownerGuid
  return { isOwner, key: isOwner ? 'owner' : guid, name, guid }
}

/** A stable, id-safe session identity for one group member. */
export function guestSessionId(prefix, guid) {
  const base = safeSessionPart(prefix) || 'session-telemost-guest'
  // The guid's alphanumerics are unique enough for one chat; dropping the
  // dashes keeps the identity short and readable in the sidebar.
  const compact = String(guid ?? '').replace(/[^A-Za-z0-9]/g, '')
  const suffix = compact.slice(0, 12)
  return suffix ? `${base}-${suffix}` : base
}

/** Session ids accept arbitrary strings; keep them readable and shell-friendly. */
export function safeSessionPart(value, limit = 64) {
  return String(value ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '')
    .slice(0, limit)
}

/** The `guid` of the logged-in user from `telemost-reader whoami --json`. */
export function ownerGuidFromWhoami(payload) {
  const guid = payload?.guid
  return typeof guid === 'string' && guid.trim() ? guid.trim() : null
}

/**
 * Sign a message with its author so the answering agent knows whom it is
 * addressing. The owner is signed too: the persona asks for a personal answer
 * by name, and only the signature carries that name. When the owner's display
 * name is missing the message stays as it is.
 */
export function withSpeaker(participant, text) {
  if (!participant) return text
  const name = participant.name || (participant.isOwner ? '' : 'участник группы')
  if (!name) return text
  return `${name}: ${text}`
}
