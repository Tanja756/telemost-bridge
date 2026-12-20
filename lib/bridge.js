/**
 * The bridge itself: one messenger chat <-> one DSH session.
 *
 * Inbound: a supervised `telemost-reader watch --json` child reports every new
 * message. After loop filtering, the text is queued into the target session as
 * an ordinary user turn through `ctx.sessionController.prompt`.
 *
 * Outbound: the bridge listens to the session's own event feed and, when a turn
 * ends, sends the assistant's final text back to the chat, split to messenger
 * size.
 *
 * The target session belongs to the host: it is created or resumed through the
 * session controller, exactly like a conversation opened in the Web UI, so the
 * bridge holds no agent handle and cannot delete the conversation.
 */

import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

import { prefixBody, splitForMessenger } from './chunk.js'
import { inboundText } from './inbound.js'
import { Ledger } from './ledger.js'
import { guestSessionId, ownerGuidFromWhoami, participantOf, withSpeaker } from './participants.js'
import { makeLogger } from './log.js'
import { ReaderProcess } from './reader.js'
import { parseJsonObject, runCommand, sleep, TimeoutError, withTimeout } from './util.js'

/** Turn-end reasons that mean the answer is not a normal completion. */
const FAILED_REASONS = new Set(['aborted', 'blocked', 'error', 'max-tokens', 'interrupted'])

export class Bridge {
  constructor(ctx, config) {
    this.ctx = ctx
    this.config = {
      ...config,
      envFile: config.envFile || join(config.readerDir, '.env'),
    }
    this.paths = resolvePaths(this.config)
    this.log = makeLogger(ctx, join(dirname(this.paths.stateFile), 'bridge.log'))
    this.state = loadState(this.paths.stateFile)
    this.sessionId = null
    this.ownerGuid = this.config.ownerGuid || this.state.ownerGuid || null
    // sessionId -> participant, for every conversation this bridge drives.
    this.sessions = new Map()
    // guest key ('shared' or an author guid) -> sessionId
    this.guestSessions = new Map(Object.entries(this.state.guests ?? {}))
    this.ledger = null
    this.reader = null
    this.readerStopping = false
    this.restartDelayMs = 1000
    this.restartTimer = null
    this.latestText = new Map()
    this.inboundQueue = []
    this.inboundRunning = false
    this.delivery = Promise.resolve()
    this.stopping = false
    this.lastError = null
    this.delivered = 0
    this.received = 0
    this.abort = new AbortController()
    this.ready = null
  }

  // ---------------------------------------------------------------- lifecycle

  start() {
    this.ready = this.#start()
    this.ready.catch((error) => {
      this.lastError = describeError(error)
      this.log.error(`не удалось запустить мост: ${this.lastError}`)
    })
    return this.ready
  }

  async #start() {
    if (!this.config.chatId) {
      this.log.warn('chatId не задан — мост неактивен, пока группа не настроена')
      return
    }
    if (!this.config.readerDir) {
      throw new Error('readerDir не задан — нечего запускать')
    }
    mkdirSync(dirname(this.paths.stateFile), { recursive: true })
    this.ledger = new Ledger(this.paths.ledgerFile, {
      textWindowMs: Math.max(20_000, this.config.pollSeconds * 4000),
    })
    this.ctx.on('session/event', (session, event) => this.#onSessionEvent(session, event))
    await this.#resolveOwnerGuid()
    if (this.state.sessionId) {
      // A stored identity is only addressed, never re-created: `create` mints a
      // fresh conversation once the named one has started, while `prompt`
      // resolves a live session and resumes a persisted one.
      this.sessionId = this.state.sessionId
      this.log.info(`сессия из состояния: ${this.sessionId}`)
    } else {
      await this.#createOwnerSession()
    }
    this.sessions.set(this.sessionId, {
      isOwner: true,
      key: 'owner',
      name: null,
      guid: this.ownerGuid,
    })
    for (const [key, sessionId] of this.guestSessions) {
      this.sessions.set(sessionId, {
        isOwner: false,
        key,
        name: this.state.guestNames?.[key] ?? null,
        guid: key === 'shared' ? null : key,
      })
    }
    if (this.guestSessions.size) this.log.info(`сессий участников из состояния: ${this.guestSessions.size}`)
    this.#startReader()
    this.log.info(
      `мост запущен: чат ${this.config.chatId} <-> сессия ${this.sessionId}` +
        ` (проверка каждые ${this.config.pollSeconds} с)`,
    )
  }

  async stop() {
    this.stopping = true
    this.readerStopping = true
    if (this.restartTimer) clearTimeout(this.restartTimer)
    this.restartTimer = null
    this.abort.abort()
    this.reader?.stop()
    this.reader = null
    this.ledger?.save()
    await this.delivery.catch(() => {})
  }

  // ------------------------------------------------------------------ session

  /** Who is the account this bridge posts as; needed to tell authors apart. */
  async #resolveOwnerGuid() {
    if (this.ownerGuid) return
    try {
      const [command, ...prefix] = this.#readerCommand()
      const stdout = await runCommand(
        command,
        [...prefix, 'whoami', '--json', '--env', this.config.envFile],
        { timeoutMs: 60_000 },
      )
      const guid = ownerGuidFromWhoami(parseJsonObject(stdout))
      if (guid) {
        this.ownerGuid = guid
        this.state.ownerGuid = guid
        saveState(this.paths.stateFile, this.state)
        this.log.info(`владелец аккаунта: ${guid}`)
      }
    } catch (error) {
      // Without it every author counts as the owner, which keeps one session
      // instead of minting a conversation per stranger.
      this.log.warn(
        `не удалось определить владельца (${describeError(error)}); все авторы считаются владельцем`,
      )
    }
  }

  async #createOwnerSession() {
    const requested = this.state.sessionId || this.config.sessionId || undefined
    const created = await this.ctx.sessionController.create({
      ...(requested ? { sessionId: requested } : {}),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.agentPreset ? { agentPreset: this.config.agentPreset } : {}),
    })
    this.sessionId = created.sessionId
    if (this.state.sessionId !== created.sessionId) {
      this.state.sessionId = created.sessionId
      saveState(this.paths.stateFile, this.state)
    }
    this.sessions.set(created.sessionId, {
      isOwner: true,
      key: 'owner',
      name: null,
      guid: this.ownerGuid,
    })
    if (requested && created.sessionId !== requested) {
      this.log.warn(`сессия ${requested} недоступна, создана ${created.sessionId}`)
    }
    return created
  }

  /** Guest conversations are keyed by author, or shared by all of them. */
  #guestKey(participant) {
    return this.config.guestSessions === 'shared' ? 'shared' : participant.key
  }

  #guestPreset() {
    return this.config.guestAgentPreset || this.config.agentPreset
  }

  #rememberGuest(key, sessionId, participant) {
    this.guestSessions.set(key, sessionId)
    this.sessions.set(sessionId, { ...participant, isOwner: false, key })
    this.state.guests = { ...(this.state.guests ?? {}), [key]: sessionId }
    if (participant.name) {
      this.state.guestNames = { ...(this.state.guestNames ?? {}), [key]: participant.name }
    }
    saveState(this.paths.stateFile, this.state)
  }

  #forgetGuest(participant) {
    const key = this.#guestKey(participant)
    const sessionId = this.guestSessions.get(key)
    if (sessionId) this.sessions.delete(sessionId)
    this.guestSessions.delete(key)
    if (this.state.guests) {
      delete this.state.guests[key]
      saveState(this.paths.stateFile, this.state)
    }
  }

  /**
   * The conversation that answers this participant, created on first contact.
   * Returns null when the message must be left alone.
   */
  async #sessionFor(participant) {
    if (participant.isOwner) {
      if (!this.sessionId) await this.#createOwnerSession()
      return this.sessionId
    }
    if (!this.config.allowGuests) {
      this.log.info(`сообщение от ${participant.name || participant.guid} пропущено: allowGuests выключен`)
      return null
    }
    const allowed = this.config.allowedGuestGuids
    if (allowed?.length && !allowed.includes(participant.guid)) {
      this.log.warn(`сообщение от ${participant.name || participant.guid} пропущено: нет в allowedGuestGuids`)
      return null
    }
    const key = this.#guestKey(participant)
    const cached = this.guestSessions.get(key)
    if (cached) return cached

    const shared = this.config.guestSessions === 'shared'
    const requested = shared
      ? this.config.guestSessionPrefix
      : guestSessionId(this.config.guestSessionPrefix, participant.guid || participant.name)
    const created = await this.ctx.sessionController.create({
      ...(requested ? { sessionId: requested } : {}),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.#guestPreset() ? { agentPreset: this.#guestPreset() } : {}),
    })
    this.#rememberGuest(key, created.sessionId, participant)
    this.log.info(
      `новая сессия для ${participant.name || participant.guid}: ${created.sessionId}` +
        (requested && created.sessionId !== requested ? ` (запрошена ${requested})` : ''),
    )
    return created.sessionId
  }

  async #promptOnce(sessionId, text) {
    await withTimeout(
      this.ctx.sessionController.prompt(
        {
          requestId: `telemost-${randomUUID()}`,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text }],
        },
        this.abort.signal,
      ),
      this.config.promptTimeoutMs,
      `сессия ${sessionId} не подтвердила приём реплики за ${this.config.promptTimeoutMs} мс`,
    )
  }

  /** Drop the participant's conversation so the next message creates a fresh one. */
  #forgetSession(participant) {
    if (participant.isOwner) {
      delete this.state.sessionId
      this.sessionId = null
    } else {
      this.#forgetGuest(participant)
    }
    saveState(this.paths.stateFile, this.state)
  }

  /**
   * Queue one turn, recreating the conversation if it disappears or stalls.
   *
   * A session whose log was removed underneath the host keeps its in-memory
   * identity, and resolving it then never settles; the bounded prompt turns
   * that into a recoverable failure, and `create` under the same name mints a
   * replacement identity that we persist.
   */
  async #deliverPrompt(participant, text) {
    let sessionId = await this.#sessionFor(participant)
    if (!sessionId) return
    try {
      await this.#promptOnce(sessionId, text)
    } catch (error) {
      if (!isMissingSession(error) && !(error instanceof TimeoutError)) throw error
      this.log.warn(`сессия ${sessionId} недоступна (${describeError(error)}), создаю заново`)
      this.#forgetSession(participant)
      sessionId = await this.#sessionFor(participant)
      if (sessionId) await this.#promptOnce(sessionId, text)
    }
  }

  // ------------------------------------------------------------------ inbound

  #startReader() {
    if (this.readerStopping || this.stopping) return
    const [command, ...prefix] = this.#readerCommand()
    const args = [
      ...prefix,
      'watch',
      '--json',
      '--from-now',
      '--interval', String(this.config.pollSeconds),
      '--chat', this.config.chatId,
      '--env', this.config.envFile,
      '--db', this.paths.dbPath,
    ]
    const reader = new ReaderProcess({ command, args, log: this.log })
    this.log.info(`запуск читателя: ${command} ${args.join(' ')}`)
    reader.on('message', (message) => this.#onInbound(message))
    reader.on('stderr', (line) => this.log.warn(`читатель: ${line}`))
    reader.on('exit', (info) => this.#onReaderExit(info))
    this.reader = reader
    reader.start()
  }

  #readerCommand() {
    if (this.config.readerCommand?.length) return this.config.readerCommand
    const bin = join(this.config.readerDir, '.venv', 'bin', 'telemost-reader')
    if (existsSync(bin)) return [bin]
    return ['uv', 'run', '--offline', '--project', this.config.readerDir, 'telemost-reader']
  }

  #onReaderExit({ code, signal, error, healthy }) {
    this.reader = null
    if (this.readerStopping || this.stopping) return
    if (healthy) this.restartDelayMs = 1000
    const reason = error ? describeError(error) : `код ${code ?? '?'}${signal ? `, сигнал ${signal}` : ''}`
    this.lastError = reason
    this.log.warn(`читатель остановился (${reason}); перезапуск через ${this.restartDelayMs / 1000} с`)
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      this.#startReader()
    }, this.restartDelayMs)
    this.restartDelayMs = Math.min(this.restartDelayMs * 2, 60_000)
  }

  #onInbound(message) {
    if (this.stopping || !message) return
    const chatId = message.chat_id
    if (this.config.chatId && chatId !== this.config.chatId) return
    const tsMcs = Number(message.ts_mcs)
    if (!Number.isFinite(tsMcs) || tsMcs <= 0) return

    // Loop protection, layer 1: our own sent message came back through polling.
    if (this.ledger?.hasSent(chatId, tsMcs)) return

    const text = inboundText(message)
    if (!text) return

    // Loop protection, layer 2: the text window covers the send/ledger race.
    if (this.ledger?.isPending(chatId, text)) return

    const participant = participantOf(message, this.ownerGuid)
    const speaker = withSpeaker(participant, text)

    this.received += 1
    this.log.info(
      `получено сообщение (ts_mcs=${tsMcs}, символов ${speaker.length}, автор ` +
        `${participant.name || participant.guid || '?'}${participant.isOwner ? ', владелец' : ''})`,
    )
    this.#queueInbound({ participant, text: speaker })
  }

  #queueInbound(item) {
    this.inboundQueue.push(item)
    if (this.inboundRunning) return
    this.inboundRunning = true
    void this.#drainInbound()
  }

  async #drainInbound() {
    try {
      while (this.inboundQueue.length && !this.stopping) {
        const item = this.inboundQueue.shift()
        try {
          await this.#deliverPrompt(item.participant, item.text)
        } catch (error) {
          this.lastError = describeError(error)
          this.log.error(`не удалось передать сообщение в сессию: ${this.lastError}`)
        }
      }
    } finally {
      this.inboundRunning = false
    }
  }

  // ----------------------------------------------------------------- outbound

  #onSessionEvent(session, event) {
    if (this.stopping || !event) return
    const sessionId = session?.id
    // Only conversations this bridge drives are mirrored into the chat.
    if (!sessionId || !this.sessions.has(sessionId)) return

    if (event.type === 'assistant/message') {
      this.latestText.set(`${sessionId}#${event.data.turn}`, assistantText(event.data.message))
      return
    }
    if (event.type !== 'turn/end') return

    // Turn numbers are per session, so the key must carry the session too.
    const key = `${sessionId}#${event.data.turn}`
    const text = this.latestText.get(key) ?? ''
    this.latestText.delete(key)
    const reason = event.data.reason
    if (text.trim()) {
      this.#deliver(text)
      return
    }
    if (this.config.notifyErrors && isFailed(reason)) {
      this.#deliver(`⚠️ Ответ не получен: ${describeReason(reason)}`)
    }
  }

  #deliver(text) {
    this.delivery = this.delivery
      .then(() => this.deliverNow(text))
      .catch((error) => {
        this.lastError = describeError(error)
        this.log.error(`не удалось отправить ответ в чат: ${this.lastError}`)
      })
  }

  /** Split and send one answer; used by turn completion and by the send tool. */
  async deliverNow(text, chatId = this.config.chatId) {
    const parts = splitForMessenger(text, this.config.maxChars)
    if (!parts.length) return { chatId, parts: 0, messages: [] }
    const numbered = parts.length > 1 && this.config.numberParts
    const messages = []
    for (let index = 0; index < parts.length; index += 1) {
      const body = numbered ? `[${index + 1}/${parts.length}]\n${parts[index]}` : parts[index]
      const outgoing = prefixBody(body, this.config.replyPrefix)
      messages.push(await this.#sendWithRetry(outgoing, chatId, index + 1, parts.length))
      if (index < parts.length - 1 && this.config.chunkDelayMs > 0) {
        await sleep(this.config.chunkDelayMs)
      }
    }
    this.delivered += messages.length
    this.log.info(`ответ отправлен в чат: частей ${messages.length}`)
    return { chatId, parts: parts.length, messages }
  }

  /**
   * Send one part, retrying a transient failure. Retrying per part rather than
   * the whole answer keeps an already delivered prefix from being duplicated.
   */
  async #sendWithRetry(body, chatId, index, total) {
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await this.sendToChat(body, chatId)
      } catch (error) {
        lastError = error
        if (attempt === 3) break
        this.log.warn(
          `часть ${index}/${total} не ушла (${describeError(error)}), повтор ${attempt + 1}/3`,
        )
        await sleep(2000 * attempt)
      }
    }
    throw lastError
  }

  /** Send one already-sized message to a chat and remember its identity. */
  async sendToChat(body, chatId = this.config.chatId) {
    if (!chatId) throw new Error('chatId не задан')
    mkdirSync(this.paths.outboxDir, { recursive: true })
    const file = join(this.paths.outboxDir, `out-${randomUUID()}.txt`)
    this.ledger?.notePending(chatId, body)
    writeFileSync(file, body, { encoding: 'utf8', mode: 0o600 })
    try {
      const [command, ...prefix] = this.#readerCommand()
      const stdout = await runCommand(
        command,
        [
          ...prefix,
          'send',
          chatId,
          '--text-file', file,
          '--yes',
          '--json',
          '--env', this.config.envFile,
          '--db', this.paths.dbPath,
        ],
        { timeoutMs: 120_000 },
      )
      const parsed = parseJsonObject(stdout)
      const tsMcs = Number(parsed?.ts_mcs)
      if (Number.isFinite(tsMcs) && tsMcs > 0) {
        this.ledger?.rememberSent(chatId, tsMcs)
        this.ledger?.save()
      }
      return { tsMcs: Number.isFinite(tsMcs) ? tsMcs : null }
    } finally {
      rmSync(file, { force: true })
    }
  }

  // ------------------------------------------------------------------- status

  status() {
    const lines = [
      `чат: ${this.config.chatId || '(не задан)'}`,
      `сессия владельца: ${this.sessionId ?? this.state.sessionId ?? '(ещё не создана)'}`,
      `владелец аккаунта: ${this.ownerGuid ?? '(неизвестен — все авторы считаются владельцем)'}`,
      `режим участников: ${this.config.allowGuests ? this.config.guestSessions : 'выключен'}`,
    ]
    if (this.guestSessions.size) {
      const guests = [...this.guestSessions.entries()]
        .map(([key, sessionId]) => `${this.state.guestNames?.[key] ?? key} → ${sessionId}`)
        .join('; ')
      lines.push(`сессии участников (${this.guestSessions.size}): ${guests}`)
    }
    lines.push(
      `читатель: ${this.reader ? 'работает' : 'остановлен'}`,
      `получено сообщений: ${this.received}`,
      `отправлено сообщений: ${this.delivered}`,
      `проверка: каждые ${this.config.pollSeconds} с`,
      `база: ${this.paths.dbPath}`,
    )
    if (this.lastError) lines.push(`последняя ошибка: ${this.lastError}`)
    return lines.join('\n')
  }
}

// -------------------------------------------------------------------- helpers

function resolvePaths(config) {
  const stateFile = config.stateFile
    ? config.stateFile
    : join(homedir(), '.local', 'share', 'telemost-bridge', 'state.json')
  const dir = dirname(stateFile)
  return {
    stateFile,
    ledgerFile: join(dir, 'ledger.json'),
    dbPath: config.dbPath ? config.dbPath : join(dir, 'archive.db'),
    // Outgoing text is staged here rather than in the system temp directory:
    // /tmp is commonly a size- or quota-limited tmpfs, and a full one would
    // silently break every reply while the rest of the bridge keeps working.
    outboxDir: join(dir, 'outbox'),
  }
}

function loadState(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

function saveState(file, state) {
  try {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.tmp`
    writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, file)
  } catch {
    // Session identity is recoverable: the controller reports what it reused.
  }
}

function assistantText(message) {
  const parts = []
  for (const block of message?.content ?? []) {
    if (block?.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
      parts.push(block.text)
    }
  }
  return parts.join('\n\n').trim()
}

function isFailed(reason) {
  if (typeof reason === 'string') return FAILED_REASONS.has(reason)
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') {
    return FAILED_REASONS.has(reason.kind)
  }
  return false
}

function describeReason(reason) {
  if (typeof reason === 'string') return reason
  if (reason && typeof reason === 'object') {
    const detail = reason.reason ?? reason.error ?? reason.kind
    return String(detail ?? JSON.stringify(reason))
  }
  return String(reason ?? 'неизвестно')
}

function describeError(error) {
  return String(error?.message ?? error)
}

function isMissingSession(error) {
  const code = error?.code
  if (typeof code === 'string' && code.includes('not-found')) return true
  return /not-found|не найдена|not found/i.test(describeError(error))
}
