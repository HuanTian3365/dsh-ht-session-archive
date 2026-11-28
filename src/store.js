/**
 * Access to the durable session store, plus the two caches the tool keeps for
 * the lifetime of one plugin instance.
 *
 * All I/O goes through `ctx.sessionPersistence`, so storage-format details stay
 * inside the Harness. Titles come from `ctx.sessionProjectionCache` when that
 * service is mounted, and fall back to reading the log.
 */

import fsp from 'node:fs/promises'

import { EVENT_CACHE_BYTES, EVENT_CACHE_SESSIONS, LIST_TTL_MS } from './constants.js'
import { indexPath } from './local-config.js'
import { createSessionIndex } from './session-index.js'
import { createSettingsState } from './settings.js'
import { throwIfAborted } from './util.js'

export function createState() {
  return {
    listAt: 0,
    sessions: [],
    events: new Map(),
    eventBytes: 0,
    settings: createSettingsState(),
    index: createSessionIndex(indexPath()),
  }
}

/** Session headers, newest activity first; cached briefly to keep a find+read pair cheap. */
export async function loadSessions(ctx, state, signal) {
  const now = Date.now()
  if (state.sessions.length > 0 && now - state.listAt < LIST_TTL_MS) return state.sessions
  throwIfAborted(signal)
  const snapshots = await ctx.sessionPersistence.list({ signal })
  const sessions = []
  for (const snap of snapshots) {
    const header = snap?.header
    if (!header || typeof header.id !== 'string') continue
    sessions.push({
      id: header.id,
      header,
      createdAt: header.createdAt,
      cwd: typeof header.cwd === 'string' ? header.cwd : '',
      agentPreset: header.agentPreset,
      origin: header.origin,
      parentSession: header.parentSession,
      delegationDepth: header.delegationDepth ?? 0,
      isSeeded: Boolean(header.isSeeded),
      eventCount: snap.eventCount,
      sizeBytes: snap.sizeBytes,
      revision: snap.revision,
      location: snap.location,
      updatedAt: header.createdAt,
      title: '',
    })
  }
  await Promise.all(sessions.map(async (entry) => {
    entry.updatedAt = await lastActivity(entry)
  }))
  sessions.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
  state.sessions = sessions
  state.listAt = Date.now()
  return sessions
}

async function lastActivity(entry) {
  const file = entry.location?.path
  if (typeof file === 'string' && file) {
    try {
      const stat = await fsp.stat(file)
      return Math.max(stat.mtimeMs || 0, entry.createdAt || 0)
    } catch {
      return entry.createdAt || 0
    }
  }
  return entry.createdAt || 0
}

export function cachedTitle(ctx, entry) {
  if (entry.title) return entry.title
  const cache = safeService(ctx, 'sessionProjectionCache')
  if (cache && typeof cache.cachedSnapshot === 'function') {
    try {
      const header = entry.header || {
        version: 4,
        id: entry.id,
        createdAt: entry.createdAt,
        cwd: entry.cwd || undefined,
        isSeeded: entry.isSeeded,
      }
      const snap = cache.cachedSnapshot(header, ['title'])
      const title = snap?.values?.title
      if (typeof title === 'string' && title.trim()) {
        entry.title = title.trim()
        return entry.title
      }
    } catch {
      /* fall through to log-derived title */
    }
  }
  return ''
}

function safeService(ctx, name) {
  try {
    if (typeof ctx.get === 'function') {
      const value = ctx.get(name)
      if (value !== undefined) return value
    }
  } catch {
    /* not provided */
  }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/** Read only the session title from a log, without building the full extraction. */
function titleFromEvents(events) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event?.type !== 'session/title') continue
    const title = event.data?.title
    if (typeof title === 'string' && title.trim()) return title.trim()
  }
  return ''
}

/** Fill missing titles for a bounded set of sessions by reading their logs. */
export async function fillTitles(ctx, state, entries, signal) {
  const missing = entries.filter((entry) => !cachedTitle(ctx, entry))
  if (missing.length === 0) return
  const queue = missing.slice()
  const worker = async () => {
    for (;;) {
      throwIfAborted(signal)
      const entry = queue.shift()
      if (!entry) return
      try {
        const events = await readSessionEvents(ctx, state, entry, signal)
        const title = titleFromEvents(events)
        if (title) entry.title = title
      } catch {
        /* leave untitled */
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker))
}

/** Every event of one session, served from the revision-keyed cache when possible. */
export async function readSessionEvents(ctx, state, entry, signal) {
  const cached = state.events.get(entry.id)
  if (cached && cached.revision === entry.revision) {
    state.events.delete(entry.id)
    state.events.set(entry.id, cached)
    if (!entry.eventCount) entry.eventCount = cached.events.length
    return cached.events
  }
  throwIfAborted(signal)
  const handle = await ctx.sessionPersistence.open(entry.id, 'read', { signal })
  let events
  try {
    const result = await handle.read(0, undefined, { signal })
    events = result.events
  } finally {
    try { await handle.close() } catch { /* ignore */ }
  }
  rememberEvents(state, entry, events)
  // `sessionPersistence.list()` does not report an event count, so the one field
  // every renderer prints was always empty. Reading the log is the only way to
  // know it, and the log is already in hand here.
  if (!entry.eventCount) entry.eventCount = events.length
  return events
}

function rememberEvents(state, entry, events) {
  const size = Number(entry.sizeBytes) || 0
  if (size > EVENT_CACHE_BYTES / 2) return
  const previous = state.events.get(entry.id)
  if (previous) state.eventBytes -= previous.size
  state.events.set(entry.id, { revision: entry.revision, events, size })
  state.eventBytes += size
  while (state.events.size > EVENT_CACHE_SESSIONS || state.eventBytes > EVENT_CACHE_BYTES) {
    const oldest = state.events.keys().next()
    if (oldest.done) break
    const removed = state.events.get(oldest.value)
    state.events.delete(oldest.value)
    state.eventBytes -= removed?.size || 0
  }
}

/**
 * The one shared lifecycle record for the derived index, so `find`, `list` and
 * title resolution cannot disagree about whether it is usable.
 *
 * @returns {{ ready: boolean, building: boolean, error: string | null, builtWithToolResults: boolean | undefined, syncedAt: number }}
 */
export function indexStatus(state) {
  if (!state.indexStatus) {
    state.indexStatus = { ready: false, building: false, error: null, builtWithToolResults: undefined, syncedAt: 0 }
  }
  return state.indexStatus
}

/**
 * Build the index in the background and return immediately.
 *
 * A cold store needs roughly half a minute of reading to build it, and blocking
 * a search behind that is unacceptable, so the caller answers from the logs and
 * the next search finds the index warm. The returned status lets the caller tell
 * the user why this particular answer was the slow one.
 *
 * @param {object} ctx plugin context
 * @param {object} state plugin state
 * @param {Array<object>} sessions snapshot to index
 * @param {{ includeToolResults?: boolean }} [options]
 */
export function warmIndex(ctx, state, sessions, options = {}) {
  const status = indexStatus(state)
  if (!state.index || status.ready || status.building) return status
  const wantToolResults = Boolean(options.includeToolResults)
  status.building = true
  // Deliberately not tied to the caller's AbortSignal: the build must outlive the
  // request that happened to start it.
  void (async () => {
    try {
      status.ready = await state.index.sync(
        sessions,
        (entry) => readSessionEvents(ctx, state, entry),
        { includeToolResults: wantToolResults, includeInjected: false },
      )
      if (!status.ready) {
        status.error = state.index.stats().error || 'the index could not be built'
      } else {
        status.builtWithToolResults = wantToolResults
        status.syncedAt = Date.now()
      }
    } catch (error) {
      status.error = /** @type {Error} */ (error)?.message || String(error)
    } finally {
      status.building = false
    }
  })()
  return status
}
