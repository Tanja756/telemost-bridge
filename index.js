/**
 * Telemost bridge — a host-only DSH bundle.
 *
 * Makes one Yandex Telemost (Messenger) group chat a second entrance to a DSH
 * conversation: messages written in the chat become ordinary user turns of the
 * target session, and the assistant's answers are posted back to the chat,
 * split into messenger-sized parts.
 *
 * The transport is the `telemost-reader` CLI from this workspace, started as a
 * supervised child process; the session belongs to the harness and is reached
 * through `ctx.sessionController`, the same service the Web UI uses.
 *
 * The bundle imports nothing from the harness on purpose: a linked workspace
 * package cannot resolve the dsh installation's private packages, and the
 * supported host-plugin surface is `ctx` plus plain definition objects. Config
 * validation is therefore omitted; defaults live here and in
 * `cordis.patch.yml`.
 */

import { Bridge } from './lib/bridge.js'

export const name = 'telemost-bridge'

/** The bundler resolves these shipped services from the dsh installation. */
export const inject = ['sessionController', 'tools', 'credentials']

/** Defaults mirrored in `cordis.patch.yml`; a patch layer still wins over both. */
const DEFAULTS = {
  chatId: '',
  readerDir: '',
  readerCommand: undefined,
  envFile: '',
  cwd: '',
  sessionId: 'session-telemost-bridge',
  agentPreset: 'jarvis',
  /** Emoji every outgoing message starts with; empty disables it. */
  replyPrefix: '🤖',
  // Messages from other group members: answered, each in its own conversation.
  allowGuests: true,
  guestSessions: 'per-author',
  guestSessionPrefix: 'session-telemost-guest',
  guestAgentPreset: '',
  allowedGuestGuids: [],
  /** Detected through `telemost-reader whoami` when left empty. */
  ownerGuid: '',
  pollSeconds: 3,
  /** How long the session may take to acknowledge one queued message. */
  promptTimeoutMs: 30_000,
  maxChars: 3800,
  chunkDelayMs: 400,
  numberParts: true,
  stateFile: '',
  dbPath: '',
  notifyErrors: false,
  /** Days a downloaded attachment is kept; 0 keeps everything. */
  incomingRetentionDays: 7,
  /** Speak short answers instead of typing them; any failure still sends text. */
  voiceReplies: true,
  ttsModel: 'gemini-3.8-flash-lite-tts',
  ttsVoice: 'Zubenelgenubi',
  /** Credential reference holding the Google API key. */
  ttsApiKeyEnv: 'GOOGLE_API_KEY',
  /** Answers longer than this many characters are sent as text. */
  ttsMaxChars: 600,
  ttsTimeoutMs: 15_000,
  ffmpegPath: 'ffmpeg',
}

export function apply(ctx, config = {}) {
  const settings = { ...DEFAULTS, ...config }
  const bridge = new Bridge(ctx, settings)

  ctx.effect(() => {
    void bridge.start()
    return () => bridge.stop()
  })

  ctx.tools.register({
    name: 'telemost_send',
    description:
      'Send a message to the Telemost chat bridged to this harness. Long text is split automatically. ' +
      'Use it to write into the chat proactively, without waiting for an incoming message.',
    parameters: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Message text; may be long.' },
        chatId: { type: 'string', description: 'Override the configured chat id.' },
      },
      required: ['text'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      await bridge.ready
      const result = await bridge.deliverNow(args.text, args.chatId || bridge.config.chatId)
      if (!result.parts) return 'Нечего отправлять: текст пуст.'
      const identity = result.messages
        .map((message) => message.tsMcs)
        .filter((value) => value !== null)
        .join(', ')
      return `Отправлено частей: ${result.parts}${identity ? ` (ts_mcs: ${identity})` : ''}.`
    },
  })

  ctx.tools.register({
    name: 'telemost_send_file',
    description:
      'Send a local file to the Telemost chat bridged to this harness. Pictures ' +
      '(png, jpg, jpeg, gif, webp, bmp) arrive as images and may carry a caption; ' +
      'anything else arrives as a file card.',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute path to the file on this host.' },
        caption: {
          type: 'string',
          description: 'Caption for a picture. Ignored for a non-picture file.',
        },
        chatId: { type: 'string', description: 'Override the configured chat id.' },
      },
      required: ['path'],
      additionalProperties: false,
    },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute(args) {
      await bridge.ready
      const result = await bridge.sendFile(
        args.path,
        args.chatId || bridge.config.chatId,
        args.caption,
      )
      const kind = result.image ? 'картинкой' : 'файлом'
      const identity = result.tsMcs ? ` (ts_mcs: ${result.tsMcs})` : ''
      return `Отправлено ${kind}${identity}.`
    },
  })

  ctx.tools.register({
    name: 'telemost_bridge_status',
    description:
      'Report the state of the Telemost bridge: chat, target session, reader process, counters, last error.',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
    output: {
      schema: { type: 'string' },
      render: (_args, value) => [{ type: 'text', text: String(value) }],
    },
    async execute() {
      return bridge.status()
    },
  })
}
