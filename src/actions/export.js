/** `export`: write a transcript file as markdown, structured json, or raw event jsonl. */

import fsp from 'node:fs/promises'
import path from 'node:path'

import { resolveExportPath } from '../paths.js'
import { parseRoles, renderMarkdown, toJsonPayload } from '../render.js'
import { resolveTargets } from '../resolve.js'
import { readSessionEvents } from '../store.js'
import { clip, fmtSize } from '../util.js'

export async function runExport(ctx, state, input, signal, settings, cwd) {
  const targets = await resolveTargets(ctx, state, input, signal)
  const format = String(input.format || 'markdown').toLowerCase()
  if (!['markdown', 'json', 'jsonl'].includes(format)) {
    throw new Error('format must be markdown, json, or jsonl')
  }
  if (format === 'jsonl' && targets.length > 1) {
    throw new Error('jsonl export writes raw events for exactly one session; narrow session to one id')
  }
  const roles = parseRoles(input.roles)
  const primary = targets[0].entry
  const target = resolveExportPath(input.path, primary, format, targets.length, cwd)
  let file = target.file

  let body
  if (format === 'jsonl') {
    const events = await readSessionEvents(ctx, state, primary, signal)
    body = events.map((event) => JSON.stringify(event)).join('\n')
  } else if (format === 'json') {
    const payloads = targets.map(({ entry, extracted }) => toJsonPayload(entry, extracted, roles))
    body = JSON.stringify(payloads.length === 1 ? payloads[0] : payloads, null, 2)
  } else {
    body = targets.map(({ entry, extracted }) => renderMarkdown(entry, extracted, roles)).join('\n\n---\n\n')
  }

  await fsp.mkdir(path.dirname(file), { recursive: true })
  file = await writeNewFile(file, body, target.generated)

  const size = Buffer.byteLength(body, 'utf8')
  const summary = targets
    .map(({ entry, extracted }) => `${entry.id}${extracted.title ? ` "${clip(extracted.title, 50)}"` : ''} (${extracted.turns.length} turns)`)
    .join('\n')
  const note = file === target.file ? '' : ' (the previous name was taken, so this is the next free one)'
  return `Exported ${format} transcript of ${targets.length} session(s) · ${fmtSize(size)}\n${summary}\n${file}${note}`
}

/** `<dir>/<name>-2.<ext>`, the next free name after `<dir>/<name>.<ext>`. */
function withSuffix(file, index) {
  const extension = path.extname(file)
  const stem = path.basename(file, extension)
  return path.join(path.dirname(file), `${stem}-${index}${extension}`)
}

/**
 * Write a new file and never overwrite one.
 *
 * `wx` refuses to truncate anything, so an export can never destroy a file the
 * caller did not mean to replace — a silent overwrite of a source file is
 * unrecoverable. When the file name was generated here (the default location, or
 * a directory the caller named) the first free numbered variant is used instead,
 * because "export this again" should just work. A name the caller spelled out is
 * never adjusted: it either writes or reports that it exists.
 *
 * @returns {Promise<string>} the path actually written
 */
async function writeNewFile(file, body, mayRenumber) {
  try {
    await fsp.writeFile(file, body, { encoding: 'utf8', flag: 'wx' })
    return file
  } catch (error) {
    if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
    if (!mayRenumber) {
      throw new Error(`${file} already exists; export refuses to overwrite it. Pass a different path or file name.`)
    }
  }
  for (let index = 2; index <= 99; index += 1) {
    const candidate = withSuffix(file, index)
    try {
      await fsp.writeFile(candidate, body, { encoding: 'utf8', flag: 'wx' })
      return candidate
    } catch (error) {
      if (/** @type {any} */ (error)?.code !== 'EEXIST') throw error
    }
  }
  throw new Error(`${file} and its numbered variants up to -99 all exist; pass an explicit path.`)
}
