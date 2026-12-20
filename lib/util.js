/**
 * Small process helpers: one-shot command execution with a timeout, tolerant
 * JSON extraction, and a sleep.
 */

import { spawn } from 'node:child_process'

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/** Raised when a bounded operation did not settle in time. */
export class TimeoutError extends Error {
  constructor(message) {
    super(message)
    this.name = 'TimeoutError'
  }
}

/**
 * Bound a promise. A session controller call that neither resolves nor rejects
 * would otherwise stall the bridge's serial inbound queue forever, so every
 * call that can touch a stale session goes through this.
 */
export function withTimeout(promise, ms, message) {
  if (!Number.isFinite(ms) || ms <= 0) return promise
  let timer
  const guard = new Promise((_resolve, reject) => {
    timer = setTimeout(() => reject(new TimeoutError(message)), ms)
  })
  return Promise.race([promise, guard]).finally(() => clearTimeout(timer))
}

/**
 * Run a command to completion and resolve with its stdout.
 * Rejects with the collected stderr when the process fails or exceeds `timeoutMs`.
 */
export function runCommand(command, args, { cwd, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(command, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] })
    } catch (error) {
      reject(error)
      return
    }
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGKILL')
      reject(new Error(`${command} не ответил за ${Math.round(timeoutMs / 1000)} с`))
    }, timeoutMs)

    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk) => { stdout += chunk })
    child.stderr?.on('data', (chunk) => { stderr += chunk })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve(stdout)
      else reject(new Error(`${command} завершился с кодом ${code}: ${stderr.trim() || 'без вывода'}`))
    })
  })
}

/** Parse the first JSON object inside loosely wrapped command output. */
export function parseJsonObject(text) {
  const source = String(text ?? '')
  const start = source.indexOf('{')
  const end = source.lastIndexOf('}')
  if (start === -1 || end <= start) throw new Error(`не найден JSON в выводе: ${source.trim().slice(0, 200)}`)
  return JSON.parse(source.slice(start, end + 1))
}
