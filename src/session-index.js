/**
 * The derived full-text index.
 *
 * A disposable SQLite FTS5 database this plugin owns, rebuilt from the session
 * logs whenever they change. It is never the source of truth: deleting the file
 * costs one rebuild and nothing else, which is why every failure here degrades
 * to the scanning path instead of raising.
 *
 * Two tables, because matching and showing need different text:
 *
 *   docs  FTS5 over the CJK-bigram form of each document, for matching.
 *         Bigrams are what make unicode61 able to find a Han substring; see
 *         `src/cjk.js` for the measurements behind that choice.
 *   raw   the original text, so snippets read as prose instead of
 *         "机还 还处 处于 于挂".
 *
 * Why a private index rather than `ctx.sessionQuery`: the shipped backend
 * commits to `unicode61` without preprocessing, which cannot match a Han
 * substring inside a longer run (measured: "虚拟机" scores zero against
 * "查询虚拟机数量"). Indexing privately also means a DSH upgrade, a tokenizer
 * change, or the backend being switched off cannot alter what this tool returns.
 *
 * Measured on this machine, 637 sessions / 95.7 MB of text, tool output
 * excluded: about 76 MB of database and 28 seconds for the first build.
 */

import fs from 'node:fs'
import path from 'node:path'

import { buildMatch, cjkBigram, indexableQuery } from './cjk.js'
import { extractSession } from './extract.js'
import { throwIfAborted } from './util.js'

/** Schema generation; a mismatch drops and rebuilds the derived tables. */
const SCHEMA_VERSION = 3

/** How many raw matching documents one search fetches before grouping by session. */
const SEARCH_ROW_FACTOR = 8

/** Excerpt width in characters. */
const EXCERPT_WIDTH = 180

/**
 * A one-line window of `text` centred on the earliest query term.
 * @param {string} text original document text
 * @param {string} query caller query, before bigram expansion
 */
function excerptFor(text, query) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  if (flat.length <= EXCERPT_WIDTH) return flat
  const lowered = flat.toLowerCase()
  let at = -1
  for (const term of String(query ?? '').trim().split(/\s+/)) {
    if (!term) continue
    const index = lowered.indexOf(term.toLowerCase())
    if (index >= 0 && (at < 0 || index < at)) at = index
  }
  if (at < 0) return `${flat.slice(0, EXCERPT_WIDTH - 1)}…`
  const start = Math.max(0, at - Math.floor(EXCERPT_WIDTH / 3))
  const end = Math.min(flat.length, start + EXCERPT_WIDTH)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}

/**
 * @param {string} file absolute path of the derived database
 */
export function createSessionIndex(file) {
  let DatabaseSync = null
  let db = null
  let loadError = null
  let syncError = null
  let lastSyncAt = 0
  let docCount = 0

  /** node:sqlite is Node 22.5+; an older runtime simply has no index. */
  async function loadSqlite() {
    if (DatabaseSync) return DatabaseSync
    if (loadError) return null
    try {
      const mod = await import('node:sqlite')
      DatabaseSync = mod.DatabaseSync
      return DatabaseSync
    } catch (error) {
      loadError = `node:sqlite is unavailable (${/** @type {Error} */ (error).message}); using the scanning path.`
      return null
    }
  }

  function exec(sql) {
    db.exec(sql)
  }

  /** Open (creating if needed) and validate the schema generation. */
  async function open() {
    if (db) return true
    const Sqlite = await loadSqlite()
    if (!Sqlite) return false
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      db = new Sqlite(file)
      exec('PRAGMA journal_mode = WAL')
      exec('PRAGMA synchronous = NORMAL')
      const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0)
      if (version !== SCHEMA_VERSION) {
        exec('DROP TABLE IF EXISTS docs')
        exec('DROP TABLE IF EXISTS raw')
        exec('DROP TABLE IF EXISTS indexed')
        exec('DROP TABLE IF EXISTS meta')
      }
      exec(`CREATE VIRTUAL TABLE IF NOT EXISTS docs USING fts5(
        body,
        session_id UNINDEXED,
        seq UNINDEXED,
        role UNINDEXED,
        turn UNINDEXED,
        doc UNINDEXED
      )`)
      exec('CREATE TABLE IF NOT EXISTS raw (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, text TEXT)')
      exec('CREATE INDEX IF NOT EXISTS raw_session ON raw(session_id)')
      exec('CREATE TABLE IF NOT EXISTS indexed (session_id TEXT PRIMARY KEY, revision TEXT, docs INTEGER)')
      exec('CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT)')
      if (version !== SCHEMA_VERSION) exec(`PRAGMA user_version = ${SCHEMA_VERSION}`)
      docCount = Number(db.prepare('SELECT count(*) AS c FROM docs').get()?.c ?? 0)
      return true
    } catch (error) {
      syncError = `the index could not be opened (${/** @type {Error} */ (error).message}); using the scanning path.`
      try { db?.close() } catch { /* ignore */ }
      db = null
      return false
    }
  }

  /** Documents for one session, filtered exactly like the live scanning path. */
  function documentsFor(events, options) {
    const { entries, title } = extractSession(events)
    const docs = []
    // The title is indexed as its own document. `sessionProjectionCache` only
    // holds titles for recently touched sessions, so a session named months ago
    // has no usable title anywhere else; this is what makes resolving one by
    // name work at all.
    if (typeof title === 'string' && title.trim()) {
      docs.push({ seq: 0, role: 'title', turn: undefined, text: title })
    }
    for (const item of entries) {
      if (item.kind === 'reasoning') continue
      if (item.kind === 'tool-call') continue
      if (item.kind === 'tool-result' && !options.includeToolResults) continue
      if (item.role === 'user' && item.injected && !options.includeInjected) continue
      if (typeof item.text !== 'string' || !item.text.trim()) continue
      docs.push({
        seq: item.seq,
        role: item.kind === 'tool-result' ? `tool:${item.name}` : item.role,
        turn: item.turn,
        text: item.text,
      })
    }
    return docs
  }

  /**
   * Bring the index up to date with the given session list.
   *
   * Only sessions whose persistence revision changed are re-read, so a warm
   * index costs one listing, one revision query, and a handful of stat calls.
   *
   * @param {Array<object>} sessions from store.loadSessions
   * @param {(entry: object) => Promise<any[]>} readEvents
   * @param {{ includeToolResults?: boolean, includeInjected?: boolean, force?: boolean }} options
   * @param {AbortSignal} [signal]
   */
  /**
   * Serialize reconciles. The tools advertise concurrency safety, so two
   * searches can arrive at once; SQLite would reject the second `BEGIN`.
   */
  let syncChain = Promise.resolve()

  async function sync(sessions, readEvents, options, signal) {
    const run = syncChain.then(() => doSync(sessions, readEvents, options, signal))
    syncChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  async function doSync(sessions, readEvents, options, signal) {
    if (!(await open())) return false
    const opts = {
      includeToolResults: Boolean(options?.includeToolResults),
      includeInjected: Boolean(options?.includeInjected),
    }
    const force = Boolean(options?.force)
    const upsert = db.prepare('INSERT INTO indexed(session_id, revision, docs) VALUES (?, ?, ?) ON CONFLICT(session_id) DO UPDATE SET revision = excluded.revision, docs = excluded.docs')
    const forget = db.prepare('DELETE FROM indexed WHERE session_id = ?')
    const removeDocs = db.prepare('DELETE FROM docs WHERE session_id = ?')
    const removeRaw = db.prepare('DELETE FROM raw WHERE session_id = ?')
    const insertRaw = db.prepare('INSERT INTO raw(session_id, text) VALUES (?, ?)')
    const insertDoc = db.prepare('INSERT INTO docs(body, session_id, seq, role, turn, doc) VALUES (?, ?, ?, ?, ?, ?)')
    let touched = 0
    let failed = 0
    try {
      const known = new Map()
      for (const row of db.prepare('SELECT session_id, revision FROM indexed').all()) {
        known.set(String(row.session_id), String(row.revision))
      }
      for (const entry of sessions) {
        throwIfAborted(signal)
        const revision = String(entry.revision ?? `${entry.sizeBytes ?? 0}:${entry.updatedAt ?? 0}`)
        if (!force && known.get(entry.id) === revision) continue
        let docs
        try {
          docs = documentsFor(await readEvents(entry), opts)
        } catch {
          failed += 1
          continue
        }
        exec('BEGIN')
        try {
          removeDocs.run(entry.id)
          removeRaw.run(entry.id)
          for (const doc of docs) {
            const raw = insertRaw.run(entry.id, doc.text)
            insertDoc.run(cjkBigram(doc.text), entry.id, String(doc.seq ?? ''), doc.role ?? '', String(doc.turn ?? ''), String(raw.lastInsertRowid))
          }
          upsert.run(entry.id, revision, docs.length)
          exec('COMMIT')
        } catch (error) {
          exec('ROLLBACK')
          throw error
        }
        touched += 1
      }
      // Sessions that disappeared from the store must leave the index too.
      if (touched > 0 || force) {
        const live = new Set(sessions.map((entry) => entry.id))
        const gone = [...known.keys()].filter((id) => !live.has(id))
        if (gone.length > 0) {
          exec('BEGIN')
          try {
            for (const id of gone) {
              removeDocs.run(id)
              removeRaw.run(id)
              forget.run(id)
            }
            exec('COMMIT')
          } catch {
            exec('ROLLBACK')
          }
        }
      }
      docCount = Number(db.prepare('SELECT count(*) AS c FROM docs').get()?.c ?? 0)
      lastSyncAt = Date.now()
      syncError = failed > 0 ? `${failed} session log(s) could not be indexed.` : null
      return true
    } catch (error) {
      syncError = `the index could not be updated (${/** @type {Error} */ (error).message}); using the scanning path.`
      return false
    }
  }

  /**
   * Full-text search, grouped per session, with excerpts taken from the original
   * text rather than the bigram form used for matching.
   *
   * `groups` is a bounded sample (strongest sessions first) while `totalSessions`
   * and `totalDocs` are the real counts, so a caller can report "N sessions
   * matched" without fetching every row.
   *
   * @param {string} query caller text
   * @param {number} limit maximum sessions to sample
   * @param {{ role?: string }} [options] restrict to one document role, e.g. `title`
   * @returns {null | { groups: Array<{ sessionId: string, score: number, hits: Array<{ seq: number, role: string, text: string }> }>, totalSessions: number, totalDocs: number }}
   *   null when the index cannot answer (caller falls back to scanning)
   */
  function search(query, limit, options = {}) {
    if (!db) return null
    if (!indexableQuery(query)) return null
    const { clause: roleClause, params: roleParams } = roleFilter(options)
    const bound = Math.max(1, Math.min(limit, 100)) * SEARCH_ROW_FACTOR
    let rows
    let totals
    try {
      const match = buildMatch(query)
      rows = db.prepare(`SELECT session_id, seq, role, doc, bm25(docs) AS score
        FROM docs
        WHERE docs MATCH ?${roleClause}
        ORDER BY score
        LIMIT ?`).all(match, ...roleParams, bound)
      totals = db.prepare(`SELECT count(DISTINCT session_id) AS sessions, count(*) AS docs FROM docs WHERE docs MATCH ?${roleClause}`)
        .get(match, ...roleParams)
    } catch {
      return null
    }
    const totalSessions = Number(totals?.sessions ?? 0)
    const totalDocs = Number(totals?.docs ?? 0)
    if (rows.length === 0) return { groups: [], totalSessions, totalDocs }
    const getRaw = db.prepare('SELECT text FROM raw WHERE id = ?')
    const groups = new Map()
    for (const row of rows) {
      let text = ''
      try {
        text = String(getRaw.get(Number(row.doc))?.text ?? '')
      } catch {
        text = ''
      }
      const id = String(row.session_id)
      let group = groups.get(id)
      if (!group) {
        group = { sessionId: id, score: row.score, hits: [] }
        groups.set(id, group)
      }
      group.hits.push({ seq: Number(row.seq) || 0, role: String(row.role || ''), text: excerptFor(text, query) })
    }
    return {
      groups: [...groups.values()].sort((a, b) => a.score - b.score),
      totalSessions,
      totalDocs,
    }
  }

  /**
   * Build the role restriction for a search.
   *
   * `role` selects one document role (`title` for catalog lookups); `roles`
   * selects a set. Tool results are stored as `tool:<name>`, so the `tool`
   * member becomes a prefix match rather than an equality.
   *
   * @param {{ role?: string, roles?: string[] }} options
   * @returns {{ clause: string, params: string[] }}
   */
  function roleFilter(options) {
    const single = typeof options?.role === 'string' && options.role ? options.role : null
    if (single) return { clause: ' AND role = ?', params: [single] }
    const wanted = Array.isArray(options?.roles)
      ? options.roles.filter((role) => typeof role === 'string' && role)
      : []
    if (wanted.length === 0) return { clause: '', params: [] }
    const exact = wanted.filter((role) => role !== 'tool')
    const clauses = []
    const params = []
    if (exact.length > 0) {
      clauses.push(`role IN (${exact.map(() => '?').join(', ')})`)
      params.push(...exact)
    }
    if (wanted.includes('tool')) clauses.push("role LIKE 'tool:%'")
    if (clauses.length === 0) return { clause: '', params: [] }
    return { clause: ` AND (${clauses.join(' OR ')})`, params }
  }

  /** Cheap status for the find header and the config tool. */
  function stats() {
    let bytes = 0
    try { bytes = fs.statSync(file).size } catch { /* not created yet */ }
    const sessions = db ? Number(db.prepare('SELECT count(*) AS c FROM indexed').get()?.c ?? 0) : 0
    return { docs: docCount, sessions, bytes, lastSyncAt, error: syncError || loadError }
  }

  function close() {
    try { db?.close() } catch { /* ignore */ }
    db = null
  }

  return { open, sync, search, stats, close }
}
