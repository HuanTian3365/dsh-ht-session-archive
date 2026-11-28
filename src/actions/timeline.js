/**
 * `timeline`: several sessions folded into one chronological stream.
 *
 * `find` answers "which sessions mention X" and `outline` answers "what happened
 * inside this one". Neither answers "what happened between Monday and Tuesday",
 * because that crosses session boundaries — and a person's day does not stop
 * when they open a new chat. Reconstructing that by hand means listing sessions,
 * outlining each, then sorting the results in your head.
 *
 * Everything here is derived: no model, no judgement, no summarising. It emits
 * timestamped lines with `[session:seq]` anchors so any claim built on top of it
 * can be checked against the original event.
 */

import { MAX_MAX_CHARS, SCAN_CONCURRENCY } from '../constants.js'
import { extractSession } from '../extract.js'
import { matchesWorkspace } from '../paths.js'
import { loadSessions, readSessionEvents } from '../store.js'
import { parseWhen } from '../time.js'
import { clampInt, fmtDuration, fmtSize, fmtTime, oneLine, throwIfAborted } from '../util.js'

/** Sessions read at most before the caller is told to narrow the range. */
const DEFAULT_MAX_SESSIONS = 40
const MAX_MAX_SESSIONS = 200
/** Timestamped lines emitted before the output stops. */
const DEFAULT_MAX_EVENTS = 150
const MAX_MAX_EVENTS = 500
const DEFAULT_TIMELINE_CHARS = 9000

/** The seq of the first real user message in a turn, for the read anchor. */
function firstUserSeq(entries, turn) {
  for (const item of entries) {
    if (item.role === 'user' && item.turn === turn && !item.injected) return item.seq
  }
  return undefined
}

export async function runTimeline(ctx, state, input, signal) {
  const started = Date.now()
  const sessions = await loadSessions(ctx, state, signal)
  const maxSessions = clampInt(input.maxSessions, DEFAULT_MAX_SESSIONS, 1, MAX_MAX_SESSIONS)
  const maxEvents = clampInt(input.maxEvents, DEFAULT_MAX_EVENTS, 1, MAX_MAX_EVENTS)
  const maxChars = clampInt(input.maxChars, DEFAULT_TIMELINE_CHARS, 1500, MAX_MAX_CHARS)
  const now = Date.now()
  const createdSince = parseWhen(input.createdSince, now, 'createdSince')
  const createdUntil = parseWhen(input.createdUntil, now, 'createdUntil', { endOfDay: true })
  const since = parseWhen(input.since, now, 'since')
  const until = parseWhen(input.until, now, 'until', { endOfDay: true })
  const workspace = input.workspace ? String(input.workspace) : ''
  const withAssistant = Boolean(input.includeAssistant)
  // `since`/`until` are the activity axis — the same one `list` filters on. A
  // session touched inside the window is exactly the session whose turns we
  // want, even when it was created days earlier. Filtering only its turns would
  // pick the session set by creation time and then drop every turn in it.
  const windowed = since !== undefined || until !== undefined

  const scoped = []
  for (const entry of sessions) {
    if (!matchesWorkspace(entry, workspace)) continue
    const created = entry.createdAt || 0
    if (createdSince !== undefined && created < createdSince) continue
    if (createdUntil !== undefined && created > createdUntil) continue
    if (windowed) {
      // Window *overlap*, not "last activity inside the window". A session that
      // ran 14:21→18:44 does contain 14:44, so a one-minute window must still
      // find it. Reject only the two real non-overlaps: ended before the window
      // opened, or started after it closed.
      const active = entry.updatedAt || created
      if (since !== undefined && active < since) continue
      if (until !== undefined && created > until) continue
    }
    scoped.push(entry)
  }
  // A timeline reads forwards, so keep the sessions that came alive first inside
  // the window and drop the tail, saying how many were left out rather than
  // silently ending. Ordering by `updatedAt` (not `createdAt`) matters here: a
  // session created weeks ago but resumed inside the window belongs at the
  // window's start, where it actually happened, not at its creation date.
  scoped.sort(windowed
    ? (a, b) => (a.updatedAt || a.createdAt || 0) - (b.updatedAt || b.createdAt || 0)
    : (a, b) => (a.createdAt || 0) - (b.createdAt || 0))
  const chosen = scoped.slice(0, maxSessions)

  const queue = chosen.slice()
  const loaded = []
  const skipped = []
  const worker = async () => {
    for (;;) {
      throwIfAborted(signal)
      const entry = queue.shift()
      if (!entry) return
      try {
        const events = await readSessionEvents(ctx, state, entry, signal)
        loaded.push({ entry, extracted: extractSession(events) })
      } catch {
        skipped.push(entry)
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, chosen.length || 1) }, worker))
  loaded.sort((a, b) => (a.entry.createdAt || 0) - (b.entry.createdAt || 0))

  const nodes = []
  let turnCount = 0
  let sessionCount = 0
  for (const { entry, extracted } of loaded) {
    if (!entry.title) entry.title = extracted.title || ''
    const timed = extracted.turns.filter((turn) => turn.start || turn.end)
    // The turns that survive both the window and the "has content" test. Built
    // in one pass so the header can be anchored to the first turn actually shown.
    const shown = []
    for (const turn of timed) {
      const time = turn.start || turn.end
      if (since !== undefined && time < since) continue
      if (until !== undefined && time > until) continue
      if (!turn.userText && !turn.assistantText && turn.steps === 0) continue
      shown.push(turn)
    }
    // A session whose log was touched inside the window but which produced no
    // turn there would render as a header with nothing under it — a date and a
    // title that explain nothing. Drop the whole node rather than print a stub.
    if (windowed && shown.length === 0) continue
    // Anchor the header to the first turn actually shown, so the line sits where
    // the session happens *inside* the window instead of at its creation date.
    const firstTime = windowed
      ? (shown[0].start || shown[0].end)
      : (timed.length > 0 ? timed[0].start || timed[0].end : (entry.createdAt || 0))
    sessionCount += 1
    nodes.push({ kind: 'session', time: firstTime, entry, extracted })
    for (const turn of shown) {
      turnCount += 1
      nodes.push({
        kind: 'turn',
        time: turn.start || turn.end,
        end: turn.end,
        entry,
        turn,
        seq: firstUserSeq(extracted.entries, turn.turn),
      })
    }
  }
  // Session markers sort ahead of the first event they introduce.
  nodes.sort((a, b) => a.time - b.time || (a.kind === 'session' ? -1 : 1))

  const elapsed = fmtDuration(Date.now() - started)
  const lines = []
  const scopeBits = []
  if (workspace) scopeBits.push(`workspace~"${workspace}"`)
  if (createdSince !== undefined) scopeBits.push(`created since ${fmtTime(createdSince)}`)
  if (createdUntil !== undefined) scopeBits.push(`created until ${fmtTime(createdUntil)}`)
  if (since !== undefined) scopeBits.push(`events since ${fmtTime(since)}`)
  if (until !== undefined) scopeBits.push(`events until ${fmtTime(until)}`)
  lines.push(`timeline of ${sessionCount} session(s)${scopeBits.length ? ` [${scopeBits.join(', ')}]` : ''} — ${turnCount} turn(s)${elapsed ? ` in ${elapsed}` : ''}`)
  if (scoped.length > chosen.length) {
    lines.push(`(${scoped.length - chosen.length} more session(s) matched this range but were not read: maxSessions ${maxSessions}. Raise it or narrow the range.)`)
  }
  if (skipped.length > 0) lines.push(`(${skipped.length} session log(s) could not be read)`)
  if (loaded.length === 0) {
    lines.push('No session in the requested range. Widen createdSince/createdUntil, or drop the workspace filter.')
    return lines.join('\n')
  }
  // Sessions matched but nothing landed on the axis the caller filtered by.
  // Saying so beats printing an empty timeline and leaving them to guess whether
  // the range was wrong, the sessions were empty, or the tool was broken.
  if (turnCount === 0) {
    lines.push(windowed
      ? `No turn carries a timestamp inside events since/until, although ${loaded.length} session(s) were active in that window. Activity time comes from the log file, turn times from the events — they can disagree. Try createdSince/createdUntil, widen the window, or read one session directly.`
      : `${loaded.length} session(s) were read but none has a timed turn to place on the timeline.`)
  }
  lines.push('')

  let used = lines.join('\n').length
  let shown = 0
  let omitted = 0
  for (const node of nodes) {
    if (node.kind === 'turn' && shown >= maxEvents) { omitted += 1; continue }
    const block = node.kind === 'session' ? renderSessionNode(node) : renderTurnNode(node, withAssistant)
    if (used + block.length > maxChars) {
      omitted += 1
      continue
    }
    lines.push(block)
    used += block.length + 1
    if (node.kind === 'turn') shown += 1
  }
  if (omitted > 0) {
    lines.push(`[${omitted} later line(s) omitted: maxEvents ${maxEvents} or maxChars ${maxChars}. Narrow the range, raise the limits, or read a session directly.]`)
  }
  lines.push('')
  lines.push('Every line carries its [session:seq] anchor. Use action:"read" with session + fromSeq to see the full text, or action:"outline" for one session\'s turn detail.')
  return lines.join('\n')
}

function renderSessionNode(node) {
  const { entry, extracted } = node
  const span = matchSpan(extracted)
  const title = entry.title ? `"${oneLine(entry.title, 60)}"` : '(untitled)'
  const size = fmtSize(entry.sizeBytes)
  return `── ${fmtTime(node.time)}  ${shortId(entry.id)} ${title} · ${extracted.turns.length} turns${size ? ` · ${size}` : ''}${span ? ` · ${span}` : ''}`
    + `${entry.cwd ? `\n   ${entry.cwd}` : ''}`
}

function renderTurnNode(node, withAssistant) {
  const { entry, turn } = node
  const anchor = node.seq === undefined ? shortId(entry.id) : `${shortId(entry.id)}:${node.seq}`
  const when = fmtTime(node.time)
  const steps = turn.steps > 0 ? ` · ${turn.steps} step` : ''
  const tools = turn.tools.size > 0
    ? ` · ${[...turn.tools.entries()].sort((a, b) => b[1] - a[1]).slice(0, 4).map(([name, count]) => `${name}×${count}`).join(' ')}`
    : ''
  const head = `${when}  [${anchor}] t${turn.turn}${steps}${tools}`
  const parts = [head]
  if (turn.userText) parts.push(`   user: ${oneLine(turn.userText, 170)}`)
  if (withAssistant && turn.assistantText) parts.push(`   assistant: ${oneLine(turn.assistantText, 170)}`)
  return parts.join('\n')
}

/** Whole-session span, e.g. `21:48→22:39 across 2 days`. */
function matchSpan(extracted) {
  const timed = extracted.turns.filter((turn) => turn.start)
  if (timed.length === 0) return ''
  const first = timed[0].start
  const lastTurn = [...timed].reverse().find((turn) => turn.end || turn.start)
  const last = lastTurn ? (lastTurn.end || lastTurn.start) : first
  if (!last || last === first) return ''
  const minutes = Math.round((last - first) / 60000)
  if (minutes < 60) return `${minutes}m span`
  const hours = Math.round(minutes / 60)
  if (hours < 36) return `${hours}h span`
  return `${Math.round(hours / 24)}d span`
}

function shortId(id) {
  return String(id).replace(/^session-/, '').slice(0, 8)
}
