/** Workspace matching, the caller's own workspace, and export target resolution. */

import fs from 'node:fs'
import path from 'node:path'

import { normalizePath } from './util.js'

/** Working directory of the calling agent's session, for default export paths. */
export function callerCwd(exec) {
  try {
    const cwd = exec?.agent?.session?.header?.cwd
    if (typeof cwd === 'string' && cwd) return cwd
  } catch {
    /* ignore */
  }
  return process.cwd()
}

export function matchesWorkspace(entry, needle) {
  if (!needle) return true
  const target = normalizePath(needle)
  if (!target) return true
  return normalizePath(entry.cwd).includes(target)
}

/**
 * Resolve `path` to a file: an explicit file, a directory (existing or written
 * with a trailing separator), or the caller-relative `session-exports/` default.
 *
 * `generated` says whether the *file name* was chosen here or by the caller. A
 * generated name may be adjusted to avoid clobbering an earlier export; a name
 * the caller spelled out never is.
 *
 * @returns {{ file: string, generated: boolean }}
 */
export function resolveExportPath(value, entry, format, count = 1, cwd) {
  const extension = format === 'jsonl' ? 'jsonl' : format === 'json' ? 'json' : 'md'
  const safeId = entry.id.replace(/[^\w.-]+/g, '-')
  const defaultName = count > 1 ? `session-archive-${count}-sessions.${extension}` : `${safeId}.${extension}`
  const root = typeof cwd === 'string' && cwd ? cwd : process.cwd()
  const raw = value === undefined || value === null || value === '' ? '' : String(value)
  if (!raw) return { file: path.join(root, 'session-exports', defaultName), generated: true }
  const absolute = path.isAbsolute(raw) ? raw : path.resolve(root, raw)
  let isDirectory = /[\\/]$/.test(raw)
  if (!isDirectory) {
    try {
      isDirectory = fs.statSync(absolute).isDirectory()
    } catch {
      isDirectory = path.extname(absolute) === ''
    }
  }
  return isDirectory
    ? { file: path.join(absolute, defaultName), generated: true }
    : { file: absolute, generated: false }
}
