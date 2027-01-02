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
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { prefixBody, splitForMessenger } from './chunk.js'
import { inboundText, limitNote, repliesToOther, replyTarget, voicePendingTexts } from './inbound.js'
import { Ledger } from './ledger.js'
import { isImage, messageDir, prepare, safeName, uniqueName } from './media.js'
import { guestSessionId, ownerGuidFromWhoami, participantOf, withSpeaker } from './participants.js'
import { makeLogger } from './log.js'
import { ReaderProcess } from './reader.js'
import { toOggOpus, wavInfo, waveformEnvelope } from './audio.js'
import { synthesize, synthesizeLocal } from './tts.js'
import { describeImage } from './vision.js'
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
    // The account the reader posts as. With a bot account of its own this
    // differs from the owner, and it is what tells our messages from theirs.
    this.selfGuid = this.state.selfGuid || null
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
    // requestId -> { chatId, tsMcs }: which chat message a prompt came from.
    this.promptOrigins = new Map()
    // sessionId -> origins consumed by the turn in flight.
    this.turnOrigins = new Map()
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
    await this.#resolveSelf()
    this.#resolveOwner()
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
    this.#pruneIncoming()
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

  /**
   * The account the bridge posts as, straight from the reader's session.
   *
   * Resolved on every start rather than cached: the credentials can point at a
   * different account after a switch, and a stale value would let the bridge
   * answer its own messages.
   */
  async #resolveSelf() {
    try {
      const [command, ...prefix] = this.#readerCommand()
      const stdout = await runCommand(
        command,
        [...prefix, 'whoami', '--json', '--env', this.config.envFile],
        { timeoutMs: 60_000 },
      )
      const payload = parseJsonObject(stdout)
      const guid = ownerGuidFromWhoami(payload)
      if (!guid) return
      this.selfGuid = guid
      if (this.state.selfGuid !== guid) {
        this.state.selfGuid = guid
        saveState(this.paths.stateFile, this.state)
      }
      this.log.info(`аккаунт моста: ${payload.name || '?'} (${guid})`)
    } catch (error) {
      this.log.warn(
        `не удалось определить аккаунт моста (${describeError(error)}); ` +
          'свои сообщения отсекаются только по реестру',
      )
    }
  }

  /**
   * The human whose conversation is the owner's.
   *
   * Named by configuration or remembered state, never guessed from `whoami`:
   * with a bot account of its own the reader's identity is the bot, and taking
   * it for the owner would turn every person into a guest.
   */
  #resolveOwner() {
    if (this.ownerGuid) return
    this.log.warn('ownerGuid не задан — все авторы считаются владельцем и делят одну сессию')
  }

  async #createOwnerSession() {
    const requested = this.state.sessionId || this.config.sessionId || undefined
    const created = await this.ctx.sessionController.create({
      ...(requested ? { sessionId: requested } : {}),
      ...(this.config.cwd ? { cwd: this.config.cwd } : {}),
      ...(this.config.agentPreset ? { agentPreset: this.config.agentPreset } : {}),
    })
    this.#forgetLimitNote(created.sessionId)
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
    this.#forgetLimitNote(created.sessionId)
    this.#rememberGuest(key, created.sessionId, participant)
    this.log.info(
      `новая сессия для ${participant.name || participant.guid}: ${created.sessionId}` +
        (requested && created.sessionId !== requested ? ` (запрошена ${requested})` : ''),
    )
    return created.sessionId
  }

  async #promptOnce(sessionId, text, origin = null) {
    const requestId = `telemost-${randomUUID()}`
    if (origin) {
      // The session echoes this id back in its `user/message` event, which is
      // how the bridge learns which chat message a turn actually consumed.
      this.promptOrigins.set(requestId, origin)
      if (this.promptOrigins.size > 200) {
        const [oldest] = this.promptOrigins.keys()
        this.promptOrigins.delete(oldest)
      }
    }
    await withTimeout(
      this.ctx.sessionController.prompt(
        {
          requestId,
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
      this.#forgetLimitNote(this.sessionId)
      delete this.state.sessionId
      this.sessionId = null
    } else {
      this.#forgetLimitNote(this.guestSessions.get(this.#guestKey(participant)))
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
  async #deliverPrompt(participant, text, origin = null) {
    let sessionId = await this.#sessionFor(participant)
    if (!sessionId) return
    if (origin?.chatId) this.#rememberSessionChat(sessionId, origin.chatId)
    try {
      await this.#promptOnce(sessionId, this.#withLimitNote(sessionId, text), origin)
    } catch (error) {
      if (!isMissingSession(error) && !(error instanceof TimeoutError)) throw error
      this.log.warn(`сессия ${sessionId} недоступна (${describeError(error)}), создаю заново`)
      this.#forgetSession(participant)
      sessionId = await this.#sessionFor(participant)
      if (sessionId) {
        if (origin?.chatId) this.#rememberSessionChat(sessionId, origin.chatId)
        await this.#promptOnce(sessionId, this.#withLimitNote(sessionId, text), origin)
      }
    }
  }

  /**
   * The chat a session was last addressed in.
   *
   * A reply goes back where the question came from, and a scheduled turn — one
   * nobody triggered — goes to the last chat the conversation used.
   */
  #rememberSessionChat(sessionId, chatId) {
    if (!sessionId || !chatId) return
    const map = (this.state.sessionChats ??= {})
    if (map[sessionId] === chatId) return
    map[sessionId] = chatId
    saveState(this.paths.stateFile, this.state)
  }

  /** Where an answer to this session belongs, with the group as the last resort. */
  #chatFor(sessionId) {
    return this.state.sessionChats?.[sessionId] || this.config.chatId || null
  }

  /**
   * Prefix the opening message of a conversation with the current voice budget.
   *
   * The persona asks for brevity, but only the bridge knows the character count
   * that decides whether an answer is spoken or typed. The note is stamped per
   * conversation and repeated after the limit changes — never more often.
   */
  #withLimitNote(sessionId, text) {
    const limit = Number(this.config.ttsMaxChars)
    if (!this.config.voiceReplies || !Number.isFinite(limit) || limit <= 0) return text
    const seen = (this.state.limitNotes ??= {})
    if (seen[sessionId] === limit) return text
    seen[sessionId] = limit
    saveState(this.paths.stateFile, this.state)
    return `${limitNote(limit)}\n\n${text}`
  }

  /** A conversation that is recreated has to be told the budget again. */
  #forgetLimitNote(sessionId) {
    if (!sessionId || !this.state.limitNotes || !(sessionId in this.state.limitNotes)) return
    delete this.state.limitNotes[sessionId]
    saveState(this.paths.stateFile, this.state)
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
      // In push mode the interval is the reconciliation period, not the poll
      // period: events arrive on their own, history only closes holes.
      '--interval', String(this.config.pushEvents ? this.config.reconcileSeconds : this.config.pollSeconds),
      // Every chat the bot sees: the group, its threads and private dialogs.
      // Which of them may be answered is decided below, not by the reader.
      '--all',
      ...(this.config.pushEvents ? ['--push'] : []),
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
    // Chats the operator allows. An empty list means every chat the bot is in;
    // messages it wrote itself are dropped later, by author.
    const allowed = this.config.listenChatIds
    if (Array.isArray(allowed) && allowed.length && !allowed.includes(chatId)) return
    const tsMcs = Number(message.ts_mcs)
    if (!Number.isFinite(tsMcs) || tsMcs <= 0) return

    // Loop protection, layer 0: the bridge posts from its own account, so its
    // messages are recognised by author — exactly, with no timing involved.
    if (this.selfGuid && message.author_guid === this.selfGuid) return

    // A reply to somebody else is that person's business, not ours. A reply to
    // the bridge, or a message with no quote at all, is addressed to us.
    if (repliesToOther(message, this.selfGuid)) return

    // Loop protection, layer 1: a voice clip this bridge uploaded. Its id is
    // known before the push, so the poller cannot outrun this the way it can
    // outrun a timestamp.
    if (message.voice?.file_id && this.ledger?.hasVoiceFile(message.voice.file_id)) return

    // Loop protection, layer 2: our own sent message came back through polling.
    if (this.ledger?.hasSent(chatId, tsMcs)) return

    const text = inboundText(message)
    if (!text) return

    // Loop protection, layer 3: the text window covers the send/ledger race.
    if (this.ledger?.isPending(chatId, text)) return

    const participant = participantOf(message, this.ownerGuid)
    const speaker = withSpeaker(participant, text)

    this.received += 1
    this.log.info(
      `получено сообщение (ts_mcs=${tsMcs}, символов ${speaker.length}, автор ` +
        `${participant.name || participant.guid || '?'}${participant.isOwner ? ', владелец' : ''})`,
    )
    // The queue keeps the unsigned body: the signature belongs on the final
    // text, once attachments and the quote block have been merged in.
    this.#queueInbound({ participant, text, message, tsMcs })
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
          // Attachments are fetched before the turn is queued, so the agent
          // always sees the files of a message that names them, and a slow
          // download cannot let a later message overtake this one.
          const paths = item.message
            ? await this.#downloadAttachments(item.tsMcs, item.message)
            : new Map()
          const shots = item.message ? await this.#describeAttachments(item.message, paths) : new Map()
          const body = item.message
            ? (inboundText(item.message, paths, shots) ?? item.text)
            : item.text
          // Signing happens here, not on arrival: the name has to introduce
          // everything the session reads, attachments and quotes included.
          await this.#deliverPrompt(item.participant, withSpeaker(item.participant, body), {
            chatId: item.message?.chat_id ?? null,
            tsMcs: item.tsMcs,
          })
        } catch (error) {
          this.lastError = describeError(error)
          this.log.error(`не удалось передать сообщение в сессию: ${this.lastError}`)
        }
      }
    } finally {
      this.inboundRunning = false
    }
  }

  // ------------------------------------------------------------------- files

  /**
   * Download every attachment of one message and map its id to the local file.
   *
   * A failure is logged and skipped rather than failing the turn: the message
   * still reaches the session, with the file named but not openable.
   */
  async #downloadAttachments(tsMcs, message) {
    const attachments = (Array.isArray(message?.attachments) ? message.attachments : [])
      .filter((attachment) => attachment && typeof attachment.id === 'string' && attachment.id)
    const paths = new Map()
    if (!attachments.length) return paths

    const dir = messageDir(this.paths.incomingDir, tsMcs)
    const taken = new Set()
    for (const attachment of attachments) {
      const name = uniqueName(safeName(attachment.name), taken)
      try {
        paths.set(attachment.id, await this.#downloadOne(dir, attachment.id, name))
      } catch (error) {
        this.log.warn(
          `не удалось скачать «${attachment.name ?? attachment.id}»: ${describeError(error)}`,
        )
      }
    }
    return paths
  }

  /**
   * Fetch one attachment through the reader CLI, which owns the protocol.
   *
   * The file is named as asked, but the directory is listed around the call so
   * a reader that names the file by itself still yields the path that landed.
   */
  async #downloadOne(dir, fileId, name) {
    const before = prepare(dir)
    const [command, ...prefix] = this.#readerCommand()
    await runCommand(
      command,
      [
        ...prefix,
        'download',
        fileId,
        '--out', dir,
        '--name', name,
        '--json',
        '--env', this.config.envFile,
        '--db', this.paths.dbPath,
      ],
      { timeoutMs: 120_000 },
    )
    const expected = join(dir, name)
    if (existsSync(expected)) return expected
    const added = readdirSync(dir).filter((entry) => !before.has(entry))
    return added.length === 1 ? join(dir, added[0]) : expected
  }

  /**
   * Send a local file to a chat, as a picture when the messenger renders it
   * inline and as a file card otherwise. A caption only survives on a picture.
   */
  async sendFile(path, chatId = this.config.chatId, caption) {
    if (!chatId) throw new Error('chatId не задан')
    const file = resolve(String(path ?? ''))
    if (!file) throw new Error('Путь к файлу не задан')
    if (!existsSync(file)) throw new Error(`Файл не найден: ${file}`)

    const picture = isImage(file)
    const [command, ...prefix] = this.#readerCommand()
    const args = [...prefix, picture ? 'send-image' : 'send-file', chatId, file]
    if (caption && picture) args.push('--caption', String(caption))
    args.push('--yes', '--json', '--env', this.config.envFile, '--db', this.paths.dbPath)

    const stdout = await runCommand(command, args, { timeoutMs: 180_000 })
    const parsed = parseJsonObject(stdout)
    const tsMcs = Number(parsed?.ts_mcs)
    if (Number.isFinite(tsMcs) && tsMcs > 0) {
      // The poller will report our own message back; the ledger is what keeps
      // it from becoming a turn.
      this.ledger?.rememberSent(chatId, tsMcs)
      this.ledger?.save()
    }
    return { tsMcs: Number.isFinite(tsMcs) ? tsMcs : null, image: picture }
  }

  /** Drop received attachments and staged speech older than the retention window. */
  #pruneIncoming() {
    const days = Number(this.config.incomingRetentionDays)
    if (!Number.isFinite(days) || days <= 0) return
    const cutoff = Date.now() - days * 86_400_000
    let removed = 0
    for (const root of [this.paths.incomingDir, this.paths.voiceDir]) {
      let entries
      try {
        entries = readdirSync(root)
      } catch {
        continue
      }
      for (const entry of entries) {
        const full = join(root, entry)
        try {
          if (statSync(full).mtimeMs < cutoff) {
            rmSync(full, { recursive: true, force: true })
            removed += 1
          }
        } catch {
          // A concurrent removal or an unreadable entry is not worth failing over.
        }
      }
    }
    if (removed) this.log.info(`удалено старых вложений: ${removed}`)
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
    if (event.type === 'user/message') {
      // Which of our prompts this turn actually consumed, and from which chat.
      const rpcId = event.data?.source?.rpcId
      const origin = rpcId ? this.promptOrigins.get(rpcId) : null
      if (origin) this.promptOrigins.delete(rpcId)
      if (origin) {
        const list = this.turnOrigins.get(sessionId) ?? []
        list.push(origin)
        this.turnOrigins.set(sessionId, list)
      }
      return
    }
    if (event.type !== 'turn/end') return

    // Turn numbers are per session, so the key must carry the session too.
    const key = `${sessionId}#${event.data.turn}`
    const text = this.latestText.get(key) ?? ''
    this.latestText.delete(key)
    const origins = this.turnOrigins.get(sessionId) ?? []
    this.turnOrigins.delete(sessionId)
    const replyTo = replyTarget(origins)
    const chatId = replyTo?.chatId || this.#chatFor(sessionId)
    const reason = event.data.reason
    if (text.trim()) {
      if (this.#speakInstead(text, reason, chatId)) this.#deliverVoice(text, chatId, replyTo)
      else this.#deliver(text, chatId, replyTo)
      return
    }
    if (this.config.notifyErrors && isFailed(reason)) {
      this.#deliver(`⚠️ Ответ не получен: ${describeReason(reason)}`, chatId, null)
    }
  }

  /**
   * Whether this answer should be spoken rather than typed: only short ones,
   * never a failed turn, and only while voice replies are switched on.
   */
  #speakInstead(text, reason, chatId = this.config.chatId) {
    if (!this.config.voiceReplies || !chatId) return false
    if (isFailed(reason)) return false
    const phrase = String(text ?? '').trim()
    if (!phrase) return false
    const limit = Number(this.config.ttsMaxChars)
    if (Number.isFinite(limit) && limit > 0 && phrase.length > limit) {
      this.log.info(
        `ответ длиной ${phrase.length} символов — озвучка пропущена (лимит ${limit}), отправляю текстом`,
      )
      return false
    }
    return true
  }

  #deliver(text, chatId = this.config.chatId, replyTo = null) {
    this.delivery = this.delivery
      .then(() => this.deliverNow(text, chatId, { replyTo }))
      .catch((error) => {
        this.lastError = describeError(error)
        this.log.error(`не удалось отправить ответ в чат: ${this.lastError}`)
      })
  }

  #deliverVoice(text, chatId = this.config.chatId, replyTo = null) {
    this.delivery = this.delivery
      .then(() => this.#voiceOrText(text, chatId, replyTo))
      .catch((error) => {
        this.lastError = describeError(error)
        this.log.error(`не удалось отправить ответ в чат: ${this.lastError}`)
      })
  }

  /**
   * Speak the answer, and send it as text when anything about that fails.
   *
   * Speech is the nicer delivery, never the only one: a refused key, a rate
   * limit, a missing `ffmpeg` or an upload the messenger rejects all end in the
   * same text the bridge would have sent anyway.
   */
  async #voiceOrText(text, chatId = this.config.chatId, replyTo = null) {
    try {
      await this.#sendVoiceNow(text, chatId, replyTo)
      return
    } catch (error) {
      this.log.warn(
        `голосовой ответ не получился (${describeError(error)}), отправляю текстом`,
      )
    }
    await this.deliverNow(text, chatId, { replyTo })
  }

  /**
   * Synthesize, re-encode, upload and push one voice message.
   *
   * The transcript travels with the audio: the upload endpoint takes the
   * client's own text when `recognized` is set, so the messenger shows the
   * words next to the player and no speech recognition is involved.
   */
  async #sendVoiceNow(text, chatId = this.config.chatId, replyTo = null) {
    const wav = await this.#synthesizeVoice(text)

    const info = wavInfo(wav)
    mkdirSync(this.paths.voiceDir, { recursive: true })
    const stem = `voice-${randomUUID()}`
    const wavPath = join(this.paths.voiceDir, `${stem}.wav`)
    const oggPath = join(this.paths.voiceDir, `${stem}.ogg`)
    // The poller can report our own message before the push reply reaches us,
    // so the text window has to cover the send — the same guard the text path
    // uses. Both rendered forms are noted because the reader marks voice
    // transcripts, and that is what the poller shows us.
    for (const pending of voicePendingTexts(text)) this.ledger?.notePending(chatId, pending)
    try {
      writeFileSync(wavPath, wav)
      await toOggOpus(wavPath, oggPath, { ffmpeg: this.config.ffmpegPath })
      const waveform = waveformEnvelope(wav, info)

      const [command, ...prefix] = this.#readerCommand()
      // Upload and push are two steps on purpose: the clip gets its `file/<uuid>`
      // in the first one, so the id is recorded before the message exists and a
      // poll cannot outrun the guard — something neither a timestamp nor a text
      // hash can promise.
      const uploaded = parseJsonObject(
        await runCommand(
          command,
          [
            ...prefix,
            'upload-voice',
            chatId,
            oggPath,
            '--json',
            '--env', this.config.envFile,
            '--db', this.paths.dbPath,
          ],
          { timeoutMs: 120_000 },
        ),
      )
      const fileId = typeof uploaded?.file_id === 'string' ? uploaded.file_id.trim() : ''
      if (!fileId) throw new Error('загрузка голосового не вернула file_id')
      this.ledger?.rememberVoiceFile(fileId)
      this.ledger?.save()

      const uploadedSize = Number(uploaded?.size)
      const stdout = await runCommand(
        command,
        [
          ...prefix,
          'send-voice',
          chatId,
          oggPath,
          '--file-id', fileId,
          ...(Number.isFinite(uploadedSize) && uploadedSize > 0 ? ['--size', String(uploadedSize)] : []),
          ...(replyTo?.tsMcs ? ['--reply-to', String(replyTo.tsMcs)] : []),
          '--duration', String(info.durationMs),
          '--text', text,
          '--waveform', waveform,
          '--name', 'voice.ogg',
          '--yes',
          '--json',
          '--env', this.config.envFile,
          '--db', this.paths.dbPath,
        ],
        { timeoutMs: 180_000 },
      )

      const parsed = parseJsonObject(stdout)
      const tsMcs = Number(parsed?.ts_mcs)
      if (Number.isFinite(tsMcs) && tsMcs > 0) {
        // The id above already covers the race; the timestamp still identifies
        // the message after a restart.
        this.ledger?.rememberSent(chatId, tsMcs)
        this.ledger?.save()
      }
      this.delivered += 1
      this.log.info(
        `голосовой ответ отправлен в чат (${info.durationMs} мс, ${Math.round(wav.length / 1024)} КБ WAV)`,
      )
      return { tsMcs: Number.isFinite(tsMcs) ? tsMcs : null }
    } finally {
      rmSync(wavPath, { force: true })
      rmSync(oggPath, { force: true })
    }
  }

  /**
   * One spoken clip from whichever engine the profile picked.
   *
   * The local server is a machine on the same network, so a reply that reaches
   * it never leaves the house; Gemini stays available for a profile that has no
   * such machine or wants its voice instead.
   */
  async #synthesizeVoice(text) {
    if (this.config.ttsProvider === 'local') {
      return await synthesizeLocal({
        url: this.config.ttsLocalUrl,
        text,
        voice: this.config.ttsLocalVoice,
        timeoutMs: this.config.ttsLocalTimeoutMs,
      })
    }
    return await synthesize({
      apiKey: await this.#ttsKey(),
      text,
      model: this.config.ttsModel,
      voice: this.config.ttsVoice,
      timeoutMs: this.config.ttsTimeoutMs,
    })
  }

  /** The speech credential, resolved per reply so a rotation needs no restart. */
  #ttsKey() {
    return this.#secret(this.config.ttsApiKeyEnv, 'ttsApiKeyEnv')
  }

  /** The vision credential, kept apart so the two can be rotated separately. */
  #visionKey() {
    return this.#secret(this.config.visionApiKeyEnv, 'visionApiKeyEnv')
  }

  /** One credential from the DSH store, then the environment, then nothing. */
  async #secret(ref, setting) {
    if (!ref) throw new Error(`не задан ${setting}`)
    try {
      const hit = await this.ctx.credentials?.resolve(ref)
      if (hit?.value) return hit.value
    } catch (error) {
      this.log.warn(`не удалось прочитать ключ ${ref}: ${describeError(error)}`)
    }
    const fromEnv = process.env[ref]
    if (fromEnv) return fromEnv
    throw new Error(`ключ ${ref} не найден`)
  }

  /**
   * Describe every picture among the downloaded attachments.
   *
   * The session's own model cannot look at images, so the picture would reach it
   * as a bare path. A failure here costs the description, never the message.
   */
  async #describeAttachments(message, paths) {
    const described = new Map()
    if (!this.config.visionEnabled) return described
    const attachments = Array.isArray(message?.attachments) ? message.attachments : []
    for (const attachment of attachments) {
      const path = paths.get(attachment?.id)
      if (!path || !isImage(path)) continue
      try {
        const about = await describeImage({
          apiKey: await this.#visionKey(),
          path,
          model: this.config.visionModel,
          maxChars: this.config.visionMaxChars,
          timeoutMs: this.config.visionTimeoutMs,
        })
        if (about) described.set(attachment.id, about)
      } catch (error) {
        this.log.warn(`не удалось распознать «${attachment?.name ?? attachment?.id}»: ${describeError(error)}`)
      }
    }
    return described
  }

  /** Split and send one answer; used by turn completion and by the send tool. */
  async deliverNow(text, chatId = this.config.chatId, { replyTo = null } = {}) {
    const parts = splitForMessenger(text, this.config.maxChars)
    if (!parts.length) return { chatId, parts: 0, messages: [] }
    const numbered = parts.length > 1 && this.config.numberParts
    const messages = []
    for (let index = 0; index < parts.length; index += 1) {
      const body = numbered ? `[${index + 1}/${parts.length}]\n${parts[index]}` : parts[index]
      const outgoing = prefixBody(body, this.config.replyPrefix)
      // Only the first part is a reply: the rest belong to the same answer.
      const reference = index === 0 ? replyTo : null
      messages.push(await this.#sendWithRetry(outgoing, chatId, reference, index + 1, parts.length))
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
  async #sendWithRetry(body, chatId, replyTo, index, total) {
    let lastError
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        return await this.sendToChat(body, chatId, { replyTo })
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
  async sendToChat(body, chatId = this.config.chatId, { replyTo = null } = {}) {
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
          replyTo?.tsMcs ? 'reply' : 'send',
          chatId,
          ...(replyTo?.tsMcs ? [String(replyTo.tsMcs)] : []),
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

  /** Whether this session belongs to a guest of the group rather than its owner. */
  isGuestSession(sessionId) {
    const entry = sessionId ? this.sessions.get(sessionId) : null
    return Boolean(entry && !entry.isOwner)
  }

  /** Look at one local image and return what a vision model makes of it. */
  async describeLocalImage(path, question) {
    return describeImage({
      apiKey: await this.#visionKey(),
      path,
      model: this.config.visionModel,
      ...(question ? { prompt: question } : {}),
      maxChars: this.config.visionMaxChars,
      timeoutMs: this.config.visionTimeoutMs,
    })
  }

  /** The chat a session talks to; a guest cannot choose another one. */
  sessionChat(sessionId) {
    return this.#chatFor(sessionId)
  }

  /**
   * Search the local archive of everything the group has written.
   *
   * Owner-only by design: the archive is the whole correspondence, not just the
   * part a guest took part in.
   */
  async searchArchive({ query, chatId = null, limit = 10 } = {}) {
    const phrase = String(query ?? '').trim()
    if (!phrase) throw new Error('пустой поисковый запрос')
    const size = Math.min(Math.max(Number(limit) || 10, 1), 30)
    const [command, ...prefix] = this.#readerCommand()
    const stdout = await runCommand(
      command,
      [
        ...prefix,
        'search',
        phrase,
        '--json',
        '--db', this.paths.dbPath,
        '--limit', String(size),
        ...(chatId ? ['--chat', chatId] : []),
      ],
      { timeoutMs: 60_000 },
    )
    const start = stdout.indexOf('[')
    const end = stdout.lastIndexOf(']')
    if (start === -1 || end <= start) return []
    return JSON.parse(stdout.slice(start, end + 1))
  }

  status() {
    const lines = [
      `чат: ${this.config.chatId || '(не задан)'}`,
      `сессия владельца: ${this.sessionId ?? this.state.sessionId ?? '(ещё не создана)'}`,
      `аккаунт моста: ${this.selfGuid ?? '(не определён)'}`,
      `владелец (человек): ${this.ownerGuid ?? '(не задан — все авторы считаются владельцем)'}`,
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
    // Attachments received from the chat land here, one directory per message.
    incomingDir: join(dir, 'incoming'),
    // Rendered speech is staged here for the moment between synthesis and send.
    voiceDir: join(dir, 'voice'),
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
