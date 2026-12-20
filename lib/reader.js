/**
 * Supervised `telemost-reader watch --json` child process.
 *
 * The child prints one JSON object per new message on stdout and diagnostic
 * lines on stderr; it stays alive until killed. This class only owns the
 * process and the line framing, not restarts or filtering.
 */

import { spawn } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createInterface } from 'node:readline'

export class ReaderProcess extends EventEmitter {
  constructor({ command, args, cwd, log }) {
    super()
    this.command = command
    this.args = args
    this.cwd = cwd
    this.log = log
    this.child = null
    this.stopping = false
    this.startedAt = 0
  }

  start() {
    if (this.stopping) return
    let child
    try {
      child = spawn(this.command, this.args, { cwd: this.cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      this.emit('exit', { code: null, signal: null, error })
      return
    }
    this.child = child
    this.startedAt = Date.now()
    this.log.info(`читатель запущен (pid ${child.pid ?? '?'})`)

    const stdout = createInterface({ input: child.stdout })
    stdout.on('line', (line) => {
      const trimmed = line.trim()
      if (!trimmed) return
      let parsed
      try {
        parsed = JSON.parse(trimmed)
      } catch {
        this.log.warn(`не разобран кадр читателя: ${trimmed.slice(0, 200)}`)
        return
      }
      this.emit('message', parsed)
    })

    const stderr = createInterface({ input: child.stderr })
    stderr.on('line', (line) => {
      const trimmed = line.trim()
      if (trimmed) this.emit('stderr', trimmed)
    })

    child.on('error', (error) => {
      this.emit('exit', { code: null, signal: null, error, healthy: false })
    })
    child.on('close', (code, signal) => {
      const healthy = this.healthy
      this.child = null
      this.emit('exit', { code, signal, error: null, healthy })
    })
  }

  /** True when the process has been alive long enough to trust a restart reset. */
  get healthy() {
    return this.child !== null && Date.now() - this.startedAt > 15_000
  }

  stop() {
    this.stopping = true
    const child = this.child
    this.child = null
    if (!child) return
    try {
      child.kill('SIGTERM')
    } catch {
      // Already gone.
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        // Already gone.
      }
    }, 5000)
    timer.unref?.()
  }
}
