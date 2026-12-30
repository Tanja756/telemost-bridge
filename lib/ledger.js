/**
 * Outbound ledger: the first loop-protection layer.
 *
 * The bot posts from the same Yandex account as its owner, so an incoming
 * message cannot be recognised as "ours" by author. Instead every chunk the
 * bridge sends is recorded here by its server timestamp (`ts_mcs`), which the
 * send API returns and which identifies the message for good. A poll that
 * later returns that same message is dropped.
 *
 * A short text-hash window covers the race between a successful send and the
 * ledger write, and survives neither restarts (it is re-read, but expires) nor
 * lost state (a fresh ledger simply trusts the timestamps it sees next).
 *
 * Voice clips get a stronger identity: the upload endpoint hands back the
 * `file/<uuid>` before the message is pushed, so a poll cannot outrun that
 * record the way it can outrun a timestamp.
 */

import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

const SENT_TTL_MS = 7 * 24 * 60 * 60 * 1000

export class Ledger {
  constructor(file, { textWindowMs = 20_000, maxEntries = 2000, maxVoices = 500 } = {}) {
    this.file = file
    this.textWindowMs = textWindowMs
    this.maxEntries = maxEntries
    this.maxVoices = maxVoices
    this.sent = new Map()
    this.pending = new Map()
    this.voices = new Map()
    this.load()
  }

  static key(chatId, value) {
    return `${chatId}|${value}`
  }

  static hash(text) {
    return createHash('sha1').update(String(text ?? '').trim()).digest('hex').slice(0, 16)
  }

  load() {
    if (!this.file) return
    try {
      const data = JSON.parse(readFileSync(this.file, 'utf8'))
      const now = Date.now()
      for (const [key, at] of Object.entries(data.sent ?? {})) {
        if (Number.isFinite(at) && now - at < SENT_TTL_MS) this.sent.set(key, at)
      }
      for (const [key, at] of Object.entries(data.pending ?? {})) {
        if (Number.isFinite(at) && now - at < this.textWindowMs) this.pending.set(key, at)
      }
      for (const [id, at] of Object.entries(data.voices ?? {})) {
        if (Number.isFinite(at) && now - at < SENT_TTL_MS) this.voices.set(id, at)
      }
    } catch {
      // Absent or corrupt state only costs the timestamp memory, which the
      // next poll rebuilds; the text window starts empty by design.
    }
  }

  save() {
    if (!this.file) return
    try {
      mkdirSync(dirname(this.file), { recursive: true })
      const payload = JSON.stringify({
        version: 1,
        sent: Object.fromEntries(this.sent),
        pending: Object.fromEntries(this.pending),
        voices: Object.fromEntries(this.voices),
      })
      const tmp = `${this.file}.tmp`
      writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.file)
    } catch {
      // Best effort: an unwritable ledger degrades to the text window only.
    }
  }

  hasSent(chatId, tsMcs) {
    return this.sent.has(Ledger.key(chatId, String(tsMcs)))
  }

  rememberSent(chatId, tsMcs) {
    this.sent.set(Ledger.key(chatId, String(tsMcs)), Date.now())
    this.prune()
  }

  notePending(chatId, text) {
    this.pending.set(Ledger.key(chatId, Ledger.hash(text)), Date.now())
    this.prune()
  }

  isPending(chatId, text) {
    const at = this.pending.get(Ledger.key(chatId, Ledger.hash(text)))
    return at !== undefined && Date.now() - at < this.textWindowMs
  }

  /**
   * Whether this voice clip is one the bridge uploaded itself.
   *
   * The id is known before the push, so this cannot lose the race the
   * timestamp and text guards can.
   */
  hasVoiceFile(fileId) {
    return this.voices.has(String(fileId ?? '').trim())
  }

  /** Remember an uploaded voice clip by its `file/<uuid>` id. */
  rememberVoiceFile(fileId) {
    const id = String(fileId ?? '').trim()
    if (!id) return
    this.voices.set(id, Date.now())
    this.prune()
  }

  prune() {
    const now = Date.now()
    for (const [key, at] of this.pending) {
      if (now - at >= this.textWindowMs) this.pending.delete(key)
    }
    if (this.sent.size > this.maxEntries) {
      const ordered = [...this.sent.entries()].sort((left, right) => left[1] - right[1])
      for (const [key] of ordered.slice(0, ordered.length - this.maxEntries)) this.sent.delete(key)
    }
    if (this.voices.size > this.maxVoices) {
      const ordered = [...this.voices.entries()].sort((left, right) => left[1] - right[1])
      for (const [key] of ordered.slice(0, ordered.length - this.maxVoices)) this.voices.delete(key)
    }
  }
}
