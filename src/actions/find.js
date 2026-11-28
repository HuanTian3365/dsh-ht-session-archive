/**
 * `find`: locate sessions by content.
 *
 * Two paths, in this order:
 *
 *   1. the derived full-text index (`src/session-index.js`), which answers in
 *      milliseconds and covers every session;
 *   2. scanning session logs, which costs one full read per candidate but needs
 *      no index and applies CJK overlap scoring.
 *
 * The index is built in the background on the first search, so the first call
 * is served by the scanning path while the index fills; later calls switch over
 * automatically. Any index problem — absent, broken, still building, a query
 * shape it cannot express — falls back to scanning, which is why this action
 * never fails because of the index.
 */

import {
  DEFAULT_LIMIT,
  DEFAULT_SCAN_LIMIT,
  MAX_LIMIT,
  MAX_SCAN_LIMIT,
  SCAN_CONCURRENCY,
} from '../constants.js'
import { extractSession } from '../extract.js'
import { sessionLabel } from '../format.js'
import { buildMatcher, snippet } from '../matcher.js'
import { parseRoles } from '../render.js'
import { matchesWorkspace } from '../paths.js'
import { cachedTitle, fillTitles, indexStatus, loadSessions, readSessionEvents, warmIndex } from '../store.js'
import { parseWhen } from '../time.js'
import { clampInt, fmtDuration, fmtTime, throwIfAborted } from '../util.js'

/** Hits per session shown from the index path. */
const INDEX_HITS_SHOWN = 4

/**
 * How long a reconciled index is trusted before it is reconciled again.
 *
 * The session being written right now changes on every turn, so reconciling
 * before every search would re-read that one large log each time. A few seconds
 * of staleness is invisible in practice and keeps repeat searches fast.
 */
const SYNC_TTL_MS = 5000

export async function runFind(ctx, state, input, signal, settings, config) {
  const matcher = buildMatcher(input.query, Boolean(input.regex))
  const sessions = await loadSessions(ctx, state, signal)
  const limit = clampInt(input.limit, DEFAULT_LIMIT, 1, MAX_LIMIT)
  const scanLimit = clampInt(input.scanLimit, Number(settings.defaultScanLimit) || DEFAULT_SCAN_LIMIT, 0, MAX_SCAN_LIMIT)
  const now = Date.now()
  const explicitSince = parseWhen(input.since, now, 'since')
  const windowSince = explicitSince === undefined && config?.searchWindow
    ? parseWhen(config.searchWindow, now, 'searchWindow')
    : undefined
  const since = explicitSince ?? windowSince
  const until = parseWhen(input.until, now, 'until', { endOfDay: true })
  const workspace = input.workspace ? String(input.workspace) : ''
  // Which kinds of text may match. One parameter instead of three booleans:
  // reasoning, injected turns and tool output are kinds of message, and `roles`
  // already selects kinds, so a flag per kind was three ways to say one thing.
  const roles = parseRoles(input.roles)
  const searchToolResults = roles.tool
  const searchInjected = roles.injected
  const searchReasoning = roles.reasoning

  const candidates = []
  for (const entry of sessions) {
    if (!matchesWorkspace(entry, workspace)) continue
    const active = entry.updatedAt || entry.createdAt || 0
    if (since !== undefined && active < since) continue
    if (until !== undefined && active > until) continue
    candidates.push(entry)
  }
  const scan = scanLimit > 0 ? candidates.slice(0, scanLimit) : candidates

  const indexed = await runIndexedFind(ctx, state, signal, input, config, matcher, {
    candidates,
    scan,
    limit,
    searchToolResults,
    searchInjected,
    searchReasoning,
    roles,
    windowSince,
    searchWindow: config?.searchWindow,
  })
  if (indexed !== null) return indexed

  // The index is the fast path, so a search that could have used one but did not
  // has to say why: otherwise the first search after a fresh install just looks
  // like the tool is slow.
  const status = indexStatus(state)
  const eligible = Boolean(config?.useIndex) && Boolean(state.index)
    && !input.regex && !searchInjected && !searchReasoning
    && !(searchToolResults && !config.indexToolResults)
  let indexNote = null
  if (eligible && !status.ready) {
    indexNote = status.building
      ? 'building the full-text index in the background right now — this answer came from reading the session logs, which is the slow path; repeat the search once it finishes and it will answer from the index in milliseconds'
      : `the full-text index is not built yet${status.error ? ` (${status.error})` : ''} — this answer came from reading the session logs`
  }

  return runScanningFind(ctx, state, signal, input, settings, matcher, {
    candidates,
    scan,
    limit,
    searchToolResults,
    searchInjected,
    searchReasoning,
    roles,
    windowSince,
    searchWindow: config?.searchWindow,
    indexNote,
  })
}

/* ------------------------------------------------------------------ */
/* Indexed path                                                       */
/* ------------------------------------------------------------------ */

/**
 * Answer from the full-text index, or return null to fall back to scanning.
 *
 * @returns {Promise<string | null>}
 */
async function runIndexedFind(ctx, state, signal, input, config, matcher, ctxInfo) {
  const { candidates, limit, searchToolResults, searchInjected, searchReasoning, roles, windowSince } = ctxInfo
  if (!config?.useIndex) return null
  // These shapes are outside what the index stores: regex scoring, injected
  // turns, reasoning blocks, and tool results when the index was built without
  // them.
  if (input.regex) return null
  if (searchInjected) return null
  if (searchReasoning) return null
  if (searchToolResults && !config.indexToolResults) return null

  const index = state.index
  if (!index) return null

  const status = indexStatus(state)
  const readEvents = (entry) => readSessionEvents(ctx, state, entry, signal)
  const wantToolResults = Boolean(config.indexToolResults)
  const options = { includeToolResults: wantToolResults, includeInjected: false }

  if (!status.ready) {
    // Build in the background: this call is served by the scanning path and the
    // next one finds a warm index.
    warmIndex(ctx, state, candidates, { includeToolResults: wantToolResults })
    return null
  }

  // stored revisions cannot tell that the indexed *scope* changed, so switching
  // indexToolResults has to rebuild rather than reconcile.
  const scopeChanged = status.builtWithToolResults !== undefined && status.builtWithToolResults !== wantToolResults

  const started = Date.now()
  const due = !status.syncedAt || Date.now() - status.syncedAt > SYNC_TTL_MS
  let synced = true
  if (scopeChanged || due) {
    try {
      synced = await index.sync(candidates, readEvents, { ...options, force: scopeChanged }, signal)
      if (synced) {
        status.builtWithToolResults = wantToolResults
        status.syncedAt = Date.now()
      }
    } catch {
      synced = false
    }
  }
  if (!synced) {
    status.ready = false
    return null
  }

  const indexRoles = [
    ...(roles.user ? ['user'] : []),
    ...(roles.assistant ? ['assistant'] : []),
    ...(roles.tool ? ['tool'] : []),
  ]
  const found = index.search(String(input.query), limit, { roles: indexRoles })
  if (found === null) return null
  const { groups, totalSessions, totalDocs } = found

  const byId = new Map(candidates.map((entry) => [entry.id, entry]))
  const kept = []
  for (const row of groups) {
    const entry = byId.get(row.sessionId)
    if (!entry) continue
    kept.push({ row, entry })
  }

  const stats = index.stats()
  // The index requires every query term (AND). The scanning path also surfaces
  // partial matches as weak hits, so an empty index answer falls back instead of
  // reporting "nothing" — that would silently lose the weak recall it provides.
  // An unhealthy index is likewise not allowed to answer "nothing".
  if (totalSessions === 0) return null

  const shown = kept.slice(0, limit)
  await fillTitles(ctx, state, shown.map((item) => item.entry), signal)

  let userHits = 0
  let assistantHits = 0
  for (const item of kept) {
    for (const hit of item.row.hits) {
      if (hit.role === 'user') userHits += 1
      else if (hit.role === 'assistant') assistantHits += 1
    }
  }

  const elapsed = fmtDuration(Date.now() - started)
  const lines = [
    `${totalSessions} session(s) matched ${matcher.describe()} — ${totalDocs} matching document(s)`
      + ` — full-text index${elapsed ? ` in ${elapsed}` : ''}`
      + ` (${stats.docs} document(s) over ${stats.sessions} session(s))`,
  ]
  if (assistantHits > 0) {
    lines.push(`(${userHits} hit(s) from user messages, ${assistantHits} from assistant text — assistant text often quotes the user, so read the seq before treating a hit as the user's own words)`)
  }
  if (windowSince !== undefined) {
    lines.push(`(since ${fmtTime(windowSince)} from searchWindow ${config.searchWindow}; pass since to widen)`)
  }
  if (stats.error) lines.push(`(index note: ${stats.error})`)
  shown.forEach((item, position) => {
    const hits = item.row.hits.length
    lines.push(`${position + 1}. ${sessionLabel(item.entry)} · ${fmtTime(item.entry.updatedAt)} · ${hits} excerpt(s)`)
    lines.push(`   ${item.entry.cwd || '(no workspace)'} · ${item.entry.id}`)
    for (const hit of item.row.hits.slice(0, INDEX_HITS_SHOWN)) {
      lines.push(`   [${hit.seq}] ${hit.role}: ${hit.text}`)
    }
  })
  if (totalSessions > shown.length) {
    lines.push(`(${totalSessions - shown.length} more matching session(s) not shown; raise limit or narrow the query)`)
  }
  // Reaching here means at least one session matched: an empty index answer
  // falls back to the scanning path above, so there is no "no match" branch.
  lines.push('Next: action:"read" session:"<id or title>" (add fromSeq/fromTurn to jump) or action:"outline" for a turn summary.')
  return lines.join('\n')
}

/* ------------------------------------------------------------------ */
/* Scanning path                                                      */
/* ------------------------------------------------------------------ */

async function runScanningFind(ctx, state, signal, input, settings, matcher, ctxInfo) {
  const { candidates, scan, limit, searchToolResults, searchInjected, searchReasoning, roles, windowSince, searchWindow, indexNote } = ctxInfo
  const started = Date.now()
  const hits = []
  let scanned = 0
  let failures = 0
  let userHits = 0
  let assistantHits = 0

  const queue = scan.slice()
  const worker = async () => {
    for (;;) {
      throwIfAborted(signal)
      const entry = queue.shift()
      if (!entry) return
      let events
      try {
        events = await readSessionEvents(ctx, state, entry, signal)
      } catch (error) {
        failures += 1
        continue
      }
      scanned += 1
      const extracted = extractSession(events)
      if (!entry.title) entry.title = extracted.title || cachedTitle(ctx, entry)
      const titleMatch = matcher.score(entry.title)
      const cwdMatch = matcher.score(entry.cwd)
      // A working-directory hit says which project a session belongs to, not what
      // it is about. It may rank a session, but promoting one to a full content
      // match on a path alone made every session under a directory look relevant.
      const titleScore = titleMatch.value * 3 + cwdMatch.value * 0.5
      const titleFull = titleMatch.full
      const matchedEntries = []
      let total = 0
      let fullHits = 0
      let maxMatched = 0
      for (const item of extracted.entries) {
        if (item.kind === 'reasoning' && !searchReasoning) continue
        if (item.kind === 'tool-result' && !searchToolResults) continue
        if (item.role === 'user' && item.injected && !searchInjected) continue
        if (item.role === 'user' && !roles.user) continue
        if (item.role === 'assistant' && !roles.assistant) continue
        if (item.role === 'tool' && !roles.tool) continue
        if (!item.text) continue
        const match = matcher.score(item.text)
        if (match.value <= 0) continue
        total += Math.min(match.value, 5)
        if (match.full) fullHits += 1
        if (match.matched > maxMatched) maxMatched = match.matched
        matchedEntries.push({ value: match.value, matched: match.matched, item })
      }
      if (titleScore > 0 || total > 0) {
        matchedEntries.sort((a, b) => b.matched - a.matched || b.value - a.value)
        const totalTerms = matcher.total || 1
        const tier = titleFull || fullHits > 0
          ? 2
          : maxMatched >= 2 && totalTerms >= 3 ? 1 : 0
        // Tied to the query only through the working directory: no content hit.
        const workspaceOnly = total === 0 && titleMatch.value === 0 && cwdMatch.value > 0
        const keep = tier === 2 ? 4 : tier === 1 ? 2 : 0
        const found = matchedEntries.slice(0, keep).map(({ item }) => ({
          seq: item.seq,
          time: item.time,
          role: item.kind === 'tool-result' ? `tool:${item.name}` : item.role,
          text: snippet(item.text, matcher),
        }))
        for (const hit of found) {
          if (hit.role === 'user') userHits += 1
          else if (hit.role === 'assistant') assistantHits += 1
        }
        hits.push({
          entry,
          score: total + titleScore,
          tier,
          workspaceOnly,
          full: tier === 2,
          count: matchedEntries.length,
          fullHits,
          found,
          turns: extracted.turns.length,
        })
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(SCAN_CONCURRENCY, scan.length || 1) }, worker))

  hits.sort((a, b) => (b.tier - a.tier)
    || (Number(a.workspaceOnly) - Number(b.workspaceOnly))
    || b.score - a.score
    || (b.entry.updatedAt || 0) - (a.entry.updatedAt || 0))
  const strong = hits.filter((hit) => hit.tier === 2).length
  const partial = hits.filter((hit) => hit.tier === 1).length
  const workspaceHits = hits.filter((hit) => hit.workspaceOnly).length
  // A directory-only hit still answers "which project was this about", so it is
  // kept and labelled rather than dropped or counted as a content match.
  const kept = hits.filter((hit) => hit.workspaceOnly
    || (hit.tier >= (strong > 0 ? 1 : 0) && (hit.tier > 0 || hit.count >= (strong > 0 ? 3 : 1))))
  const shown = kept.slice(0, limit)
  const elapsed = fmtDuration(Date.now() - started)
  const tiers = `${strong} full, ${partial} partial${workspaceHits > 0 ? `, ${workspaceHits} workspace` : ''}`
  const lines = [
    `${kept.length} session(s) matched ${matcher.describe()} — ${tiers} — scanned ${scanned}/${candidates.length} candidate session(s)${elapsed ? ` in ${elapsed}` : ''}`
      + (scan.length < candidates.length ? ` (newest ${scan.length}; raise scanLimit to widen)` : ''),
  ]
  if (failures > 0) lines.push(`(${failures} session log(s) could not be read and were skipped)`)
  if (indexNote) lines.push(`(${indexNote})`)
  if (assistantHits > 0) {
    lines.push(`(${userHits} hit(s) from user messages, ${assistantHits} from assistant text — assistant text often quotes the user, so read the seq before treating a hit as the user's own words)`)
  }
  if (windowSince !== undefined) {
    lines.push(`(since ${fmtTime(windowSince)} from searchWindow ${searchWindow}; pass since to widen)`)
  }
  shown.forEach((hit, index) => {
    const tag = hit.workspaceOnly ? ' · workspace' : hit.tier === 2 ? '' : hit.tier === 1 ? ' · partial' : ' · weak'
    lines.push(`${index + 1}. ${sessionLabel(hit.entry)} · ${fmtTime(hit.entry.updatedAt)} · ${hit.count} match(es)${tag} · ${hit.turns} turns`)
    lines.push(`   ${hit.entry.cwd || '(no workspace)'} · ${hit.entry.id}`)
    for (const item of hit.found) {
      lines.push(`   [${item.seq}] ${item.role}: ${item.text}`)
    }
  })
  if (kept.length > shown.length) lines.push(`(${kept.length - shown.length} more match(es) hidden by limit=${limit})`)
  if (kept.length === 0) {
    lines.push('No match. Try fewer or different words, drop workspace/since filters, or action:"list" to browse titles.')
  } else {
    lines.push('Next: action:"read" session:"<id or title>" (add fromSeq/fromTurn to jump) or action:"outline" for a turn summary.')
  }
  return lines.join('\n')
}
