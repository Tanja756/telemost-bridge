/**
 * Attachment helpers: which files the messenger shows as pictures, and how a
 * downloaded attachment is named on disk.
 *
 * Mirrors `media.py` in the reader, which owns the same knowledge for the
 * sending side, so both ends agree on what an "image" is.
 */

import { mkdirSync, readdirSync } from 'node:fs'
import { extname, join } from 'node:path'

/** Extensions the web client renders inline instead of as a file card. */
export const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.bmp'])

/** True when the file should go as `Image`/`Gallery` rather than `MiscFile`. */
export function isImage(path) {
  return IMAGE_EXTENSIONS.has(extname(String(path ?? '')).toLowerCase())
}

/**
 * A file name that is safe to use on disk: directory parts are dropped, control
 * characters and the characters Windows rejects are replaced, a leading dot
 * cannot produce a hidden file, and the result is bounded.
 */
export function safeName(name, fallback = 'file') {
  const base = String(name ?? '').split(/[\\/]/).pop() ?? ''
  const cleaned = base
    .replace(/[\u0000-\u001f<>:"|?*]/g, '_')
    .replace(/^\.+/, '')
    .trim()
  // Extensions matter, so the tail of an over-long name is the half to keep.
  const bounded = cleaned.length > 120 ? cleaned.slice(-120) : cleaned
  return bounded || fallback
}

/**
 * `name` with `-2`, `-3`, … inserted before its extension until it is unused,
 * remembering the chosen name in `taken` so one message cannot overwrite itself.
 */
export function uniqueName(name, taken) {
  if (!taken.has(name)) {
    taken.add(name)
    return name
  }
  const ext = extname(name)
  const stem = name.slice(0, name.length - ext.length)
  for (let n = 2; ; n += 1) {
    const candidate = `${stem}-${n}${ext}`
    if (!taken.has(candidate)) {
      taken.add(candidate)
      return candidate
    }
  }
}

/** The directory one message's attachments are downloaded into. */
export function messageDir(root, tsMcs) {
  return join(root, String(tsMcs))
}

/**
 * Create `dir` and return a listing of it, so a caller can tell which entry a
 * download added without trusting the name it asked for.
 */
export function prepare(dir) {
  mkdirSync(dir, { recursive: true })
  return new Set(readdirSync(dir))
}
