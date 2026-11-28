/**
 * Turn the `session` argument into resolved sessions.
 *
 * A reference is a full id, a unique id prefix, an id substring, or a title
 * substring; an ambiguous reference throws with the candidates instead of
 * guessing. Several references may be comma-separated.
 */

import { extractSession } from './extract.js'
import { cachedTitle, fillTitles, loadSessions, readSessionEvents } from './store.js'
import { clip, fmtTime, throwIfAborted } from './util.js'

/**
 * How many untitled sessions to re-read when a title reference misses the
 * projection cache. Reading every log would cost a full pass over the store, so
 * this stays a bounded best effort; the index carries every title and is
 * consulted right afterwards when the reference still misses.
 */
const TITLE_FILL_LIMIT = 80

export async function resolveTargets(ctx, state, input, signal) {
  const raw = input.session === undefined || input.session === null ? '' : String(input.session).trim()
  if (!raw) {
    throw new Error('session is required for read/outline/export; run action:"find" or action:"list" first')
  }
  const sessions = await loadSessions(ctx, state, signal)
  const references = raw.split(',').map((item) => item.trim()).filter(Boolean)
  const seen = new Set()
  const targets = []
  for (const reference of references) {
    throwIfAborted(signal)
    const entry = await resolveOne(ctx, state, sessions, reference, signal)
    if (seen.has(entry.id)) continue
    seen.add(entry.id)
    const events = await readSessionEvents(ctx, state, entry, signal)
    const extracted = extractSession(events)
    if (!entry.title) entry.title = extracted.title || cachedTitle(ctx, entry)
    targets.push({ entry, extracted })
  }
  if (targets.length === 0) {
    throw new Error(`no session matches "${raw}"; run action:"find" or action:"list" to locate it`)
  }
  return targets
}

async function resolveOne(ctx, state, sessions, reference, signal) {
  const lowered = reference.toLowerCase()
  let target = sessions.find((entry) => entry.id.toLowerCase() === lowered)
  if (!target) {
    const prefix = sessions.filter((entry) => entry.id.toLowerCase().startsWith(lowered))
    if (prefix.length === 1) target = prefix[0]
    else if (prefix.length > 1) throw await ambiguous(ctx, state, reference, prefix, signal)
  }
  if (!target) {
    const contains = sessions.filter((entry) => entry.id.toLowerCase().includes(lowered))
    if (contains.length === 1) target = contains[0]
    else if (contains.length > 1) {
      const ordered = contains.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      throw await ambiguous(ctx, state, reference, ordered, signal)
    }
  }
  if (!target) target = await matchTitle(ctx, state, sessions, lowered, reference, signal)
  if (!target) {
    // Titles may be missing from the projection cache; read a bounded set of logs once.
    const untitled = sessions.filter((entry) => !cachedTitle(ctx, entry)).slice(0, TITLE_FILL_LIMIT)
    if (untitled.length > 0) {
      await fillTitles(ctx, state, untitled, signal)
      target = await matchTitle(ctx, state, sessions, lowered, reference, signal)
    }
  }
  // A session untouched for a long time has no cached title at all, and reading
  // every log to find it is far too slow. The index carries each title as its
  // own document, which reaches all of them in milliseconds.
  if (!target) target = await matchTitleThroughIndex(ctx, state, sessions, reference, signal)
  if (!target) throw new Error(`no session matches "${reference}"; run action:"find" or action:"list" to locate it`)
  return target
}

/**
 * Resolve a reference against the titles stored in the derived index.
 * @returns {Promise<object | undefined>} the session, or undefined when the
 *   index is unavailable, has nothing, or the match is ambiguous
 */
async function matchTitleThroughIndex(ctx, state, sessions, reference, signal) {
  const index = state.index
  if (!index) return undefined
  let synced
  try {
    synced = await index.sync(
      sessions,
      (entry) => readSessionEvents(ctx, state, entry, signal),
      { includeToolResults: false, includeInjected: false },
      signal,
    )
  } catch {
    return undefined
  }
  if (!synced) return undefined
  const found = index.search(reference, 20, { role: 'title' })
  if (!found || found.groups.length === 0) return undefined
  const live = new Map(sessions.map((entry) => [entry.id, entry]))
  const matched = []
  for (const group of found.groups) {
    const entry = live.get(group.sessionId)
    if (entry) matched.push(entry)
  }
  if (matched.length === 1) return matched[0]
  if (matched.length > 1) {
    const ordered = matched.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
    throw await ambiguous(ctx, state, reference, ordered, signal)
  }
  return undefined
}

async function matchTitle(ctx, state, sessions, lowered, reference, signal) {
  const withTitles = sessions.map((entry) => ({ entry, title: cachedTitle(ctx, entry) }))
  const exact = withTitles.filter((row) => row.title && row.title.toLowerCase() === lowered)
  if (exact.length === 1) return exact[0].entry
  if (exact.length > 1) throw await ambiguous(ctx, state, reference, exact.map((row) => row.entry), signal)
  const partial = withTitles.filter((row) => row.title && row.title.toLowerCase().includes(lowered))
  if (partial.length === 1) return partial[0].entry
  if (partial.length > 1) {
    const ordered = partial.sort((a, b) => (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0))
    throw await ambiguous(ctx, state, reference, ordered.map((row) => row.entry), signal)
  }
  return undefined
}

function ambiguous(ctx, state, reference, entries, signal) {
  const sample = entries.slice(0, 8)
  return fillTitles(ctx, state, sample, signal).then(() => {
    const lines = [`"${reference}" matches ${entries.length} sessions; pass a longer id prefix:`]
    for (const entry of sample) {
      lines.push(`- ${entry.id} ${entry.title ? `"${clip(entry.title, 60)}"` : '(untitled)'} · ${entry.cwd || '(no workspace)'} · ${fmtTime(entry.updatedAt)}`)
    }
    if (entries.length > sample.length) lines.push(`- …${entries.length - sample.length} more`)
    return new Error(lines.join('\n'))
  })
}
