/** `list` and `workspaces`: browse sessions without reading their content. */

import { DEFAULT_LIMIT, MAX_LIMIT } from '../constants.js'
import { metaLine, sessionLabel } from '../format.js'
import { matchesWorkspace } from '../paths.js'
import { cachedTitle, fillTitles, indexStatus, loadSessions, readSessionEvents, warmIndex } from '../store.js'
import { parseWhen } from '../time.js'
import { clampInt, fmtTime } from '../util.js'

export async function runWorkspaces(ctx, state, input, signal) {
  const sessions = await loadSessions(ctx, state, signal)
  const groups = new Map()
  for (const entry of sessions) {
    const key = entry.cwd || '(no workspace)'
    const bucket = groups.get(key) || { cwd: key, count: 0, last: 0, oldest: Number.POSITIVE_INFINITY }
    bucket.count += 1
    bucket.last = Math.max(bucket.last, entry.updatedAt || 0)
    bucket.oldest = Math.min(bucket.oldest, entry.createdAt || Number.POSITIVE_INFINITY)
    groups.set(key, bucket)
  }
  const rows = [...groups.values()].sort((a, b) => b.last - a.last)
  const lines = [`${rows.length} workspaces · ${sessions.length} sessions`]
  for (const row of rows) {
    const first = Number.isFinite(row.oldest) ? `  ·  first ${fmtTime(row.oldest)}` : ''
    lines.push(`${row.cwd}  ·  ${row.count} sessions${first}  ·  last ${fmtTime(row.last)}`)
  }
  return lines.join('\n')
}

export async function runList(ctx, state, input, signal, settings, config) {
  const sessions = await loadSessions(ctx, state, signal)
  const limit = clampInt(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
  const now = Date.now()
  const explicitSince = parseWhen(input.since, now, 'since')
  const until = parseWhen(input.until, now, 'until', { endOfDay: true })
  // Creation time is a different axis from last activity: a session started in
  // August but touched yesterday has a recent mtime, so `since`/`until` cannot
  // reach it. These can.
  const createdSince = parseWhen(input.createdSince, now, 'createdSince')
  const createdUntil = parseWhen(input.createdUntil, now, 'createdUntil', { endOfDay: true })
  const timeFilterGiven = explicitSince !== undefined || until !== undefined
    || createdSince !== undefined || createdUntil !== undefined
  const windowSince = !timeFilterGiven && config?.searchWindow
    ? parseWhen(config.searchWindow, now, 'searchWindow')
    : undefined
  const since = explicitSince ?? windowSince
  const needle = input.query ? String(input.query).trim().toLowerCase() : ''
  const workspace = input.workspace ? String(input.workspace) : ''

  // `sessionProjectionCache` only holds titles for recently touched sessions, so
  // a title filter built from it alone misses anything older. The index keeps
  // every title as its own document, so it is consulted when available.
  let indexMatched = null
  let indexNote = null
  if (needle && config?.useIndex && state.index) {
    const status = indexStatus(state)
    if (!status.ready) {
      // Never block a listing behind the first build. Start it, answer from the
      // projection cache now, and say why older titles may be missing — the
      // previous version awaited a full build here, which stalled the first
      // title search of a fresh install for half a minute.
      warmIndex(ctx, state, sessions, { includeToolResults: Boolean(config.indexToolResults) })
      indexNote = 'building the full-text index in the background — older titles may be missed by this filter until it is ready; run the same filter again in about a minute for the complete result'
    } else {
      try {
        const synced = await state.index.sync(
          sessions,
          (entry) => readSessionEvents(ctx, state, entry, signal),
          { includeToolResults: Boolean(config.indexToolResults), includeInjected: false },
          signal,
        )
        if (synced) {
          const found = state.index.search(input.query, MAX_LIMIT, { role: 'title' })
          if (found) indexMatched = new Set(found.groups.map((group) => group.sessionId))
        }
      } catch {
        indexMatched = null
      }
    }
  }

  const matched = []
  for (const entry of sessions) {
    if (!matchesWorkspace(entry, workspace)) continue
    const active = entry.updatedAt || entry.createdAt || 0
    if (since !== undefined && active < since) continue
    if (until !== undefined && active > until) continue
    const created = entry.createdAt || 0
    if (createdSince !== undefined && created < createdSince) continue
    if (createdUntil !== undefined && created > createdUntil) continue
    if (needle) {
      const title = cachedTitle(ctx, entry).toLowerCase()
      const haystack = `${title}\n${entry.cwd.toLowerCase()}\n${entry.id.toLowerCase()}`
      const localHit = haystack.includes(needle)
      if (!localHit && !(indexMatched && indexMatched.has(entry.id))) continue
    }
    matched.push(entry)
    if (matched.length >= limit) break
  }

  const filters = []
  if (workspace) filters.push(`workspace~"${workspace}"`)
  if (needle) filters.push(`title/id~"${needle}"`)
  if (since !== undefined) filters.push(`since ${fmtTime(since)}${explicitSince === undefined ? ' (searchWindow)' : ''}`)
  if (until !== undefined) filters.push(`until ${fmtTime(until)}`)
  if (createdSince !== undefined) filters.push(`created since ${fmtTime(createdSince)}`)
  if (createdUntil !== undefined) filters.push(`created until ${fmtTime(createdUntil)}`)
  await fillTitles(ctx, state, matched, signal)
  const header = `showing ${matched.length} session(s)${filters.length ? ` [${filters.join(', ')}]` : ''}, newest activity first`
  const lines = [header]
  if (indexNote) lines.push(`(${indexNote})`)
  matched.forEach((entry, index) => {
    const bits = [metaLine(entry)]
    lines.push(`${index + 1}. ${sessionLabel(entry)}\n   ${bits.join('')}`)
  })
  if (matched.length >= limit) lines.push(`(capped at ${limit}; raise limit or narrow the filter)`)
  if (matched.length === 0) lines.push('No session matched. Try action:"workspaces" to see directories, or action:"find" with content words.')
  return lines.join('\n')
}
