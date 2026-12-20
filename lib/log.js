/**
 * Logging for the bridge.
 *
 * The host's console belongs to whoever launched `dsh web`, so a durable file
 * is the only place this plugin's diagnostics can be inspected afterwards. A
 * Cordis logger (or the console) is used in addition when available. Logging
 * must never throw and must never block the bridge.
 */

import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const PREFIX = '[telemost-bridge]'

export function makeLogger(ctx, file) {
  const base = ctx?.logger
  const write = (level, args) => {
    const line = args
      .map((value) => (typeof value === 'string' ? value : safeJson(value)))
      .join(' ')
    try {
      if (file) {
        mkdirSync(dirname(file), { recursive: true })
        appendFileSync(file, `${new Date().toISOString()} ${level.toUpperCase()} ${line}\n`, 'utf8')
      }
    } catch {
      // A broken log sink must not break the bridge.
    }
    try {
      if (base && typeof base[level] === 'function') base[level](...args)
      else (level === 'error' ? console.error : level === 'warn' ? console.warn : console.log)(PREFIX, ...args)
    } catch {
      // Same.
    }
  }
  return {
    file,
    info: (...args) => write('info', args),
    warn: (...args) => write('warn', args),
    error: (...args) => write('error', args),
  }
}

function safeJson(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}
