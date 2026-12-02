# Architecture

> For maintainers. 中文版：[architecture.md](architecture.md)

Internal notes for anyone changing this plugin: what each module owns, where the
data actually comes from, and which invariants must survive a refactor.

## Module map

```
index.js               plugin entry: name, inject, apply
src/tool.js            session_archive: schema, description, action dispatch
src/tool-config.js     session_archive_config: the settings tool
src/settings.js        runtime view of the persisted configuration
src/local-config.js    the config.json document this plugin owns
src/session-index.js   the derived SQLite FTS5 index
src/cjk.js             CJK bigram matching for the index
src/constants.js       limits and cache bounds
src/store.js           session listing, event reading, list/event caches, index warm-up
src/extract.js         event log -> conversation entries and turn table
src/resolve.js         the `session` argument -> resolved sessions
src/render.js          read / outline / export renderers
src/matcher.js         find query matching and snippets
src/format.js          one-line session descriptions
src/paths.js           workspace filter, caller cwd, export paths
src/time.js            since / until parsing
src/util.js            formatting, clipping, small numeric helpers
src/skill-provider.js  registers the bundled skill with the harness registry
src/actions/           browse.js, find.js, read.js, export.js, timeline.js
```

## Where the data comes from

Nothing in this plugin opens `~/.dsh/sessions` itself. Sessions are listed and read
through `ctx.sessionPersistence`, titles through `ctx.sessionProjectionCache` when
that service is mounted. Both are Harness services, which is why a storage-format
change (new jsonl version, different framing) does not reach this code.

`store.js` sits between them and the actions:

- `loadSessions` builds one entry per session and caches the list for a short TTL.
  Every entry carries `createdAt` (from the header) and `updatedAt` (the log file's
  modification time, never earlier than `createdAt`).
- `readSessionEvents` reads and caches the event array for one session.
- `warmIndex` starts an index build in the background **without** binding it to the
  caller's abort signal, so a slow build survives the call that triggered it.

## Two time axes

`createdAt` and `updatedAt` answer different questions and must not be conflated:

| Axis | Field | Parameters | Answers |
|---|---|---|---|
| creation | header `createdAt` | `createdSince` / `createdUntil` | "which sessions were opened this week" |
| activity | log file `mtime` | `since` / `until` | "which sessions were touched this week" |

`updatedAt` is an approximation with a known failure mode: a batch metadata write
(session end marker, title refresh) moves the mtime forward without any conversation
happening. It is still the right field — measured across 645 logs it sits within one
minute of the last real event in 644 of them — but callers must not assume that
"active in this window" implies "has a turn in this window". `timeline` handles that
explicitly rather than silently.

## How `timeline` selects and trims

This is the most subtle code in the plugin. Order of operations:

1. **Scope.** Filter by `workspace`, then by `createdSince`/`createdUntil`. Those are
   half-open checks on the creation axis and behave exactly like `list`.
2. **Window overlap.** When `since`/`until` are given, a session is kept only if its
   *interval* overlaps the window: `updatedAt >= since` **and** `createdAt <= until`.
   Filtering on `updatedAt` alone would drop a session that ran 14:21→18:44 when the
   caller asks about 14:44.
3. **Trim.** Sort by `updatedAt` ascending when a window was given (so the timeline
   starts where the window starts, not where the session was created), otherwise by
   `createdAt` ascending. Keep the first `maxSessions` and report how many were left
   out — never truncate silently.
4. **Load and extract.** Sessions are read concurrently up to `SCAN_CONCURRENCY`, then
   turned into entries and turns by `extract.js`.
5. **Per-session gating.** A turn survives only if its timestamp is inside the window
   *and* it carries text or steps. If the window was given and nothing survives, the
   whole session node is dropped: a header with no lines under it explains nothing.
6. **Anchor.** The session header prints the first turn that actually survived, so a
   session created weeks ago but resumed inside the window is stamped where it
   happened inside the window.
7. **Emit.** Session and turn nodes are merged and sorted by time, with a session node
   ordered just before its first turn. Output stops at `maxEvents` / `maxChars` and
   says how many lines were omitted.

Two invariants follow, and both are covered by tests:

- no session header may carry a timestamp outside the requested window;
- a zero-turn result caused by the activity/turn mismatch must explain itself rather
  than print an empty timeline.

## The full-text index

`session-index.js` owns one SQLite database next to the plugin configuration:

- `raw` holds original event text, `indexed` holds per-session revisions, so an
  incremental sync only re-reads sessions whose revision changed
- the FTS5 table uses `unicode61`; CJK text is expanded into overlapping bigrams by
  `cjk.js` before indexing, because the tokenizer cannot split Chinese
- role filtering happens in SQL: `role IN (…)` plus `role LIKE 'tool:%'` for tool output
- reconciliation is serialised through a single promise chain so two concurrent
  searches cannot build the same revision twice

The index is always optional. Every read path checks `indexStatus` first and falls
back to scanning logs when the index is missing, building, unreadable, or unable to
answer (regex query, unindexed tool output). The result header names the path that
answered, so a slow answer is attributable.

## Rendering invariants

- **`export` never overwrites.** Generated names renumber (`-2`, `-3`); an explicit
  name that exists is refused with `flag: 'wx'`.
- **`read` distinguishes truncation from completion.** When `toSeq`/`toTurn` bound the
  output, the trailer says `end of the requested range … later entries exist`; only a
  genuine end prints `end of session`. Conflating the two produces confident and wrong
  conclusions about what the user did next.
- **`roles` is one parameter.** It resolves to `{user, assistant, tool, reasoning,
  injected}` with implicit inclusion (reasoning implies assistant, injected implies
  user) so four old boolean switches could be collapsed into one.
- **Ambiguity is reported, not resolved.** A `session` reference matching several
  sessions throws with the candidate list.

## Times

`time.js` parses three forms: a span (`30m`, `12h`, `7d`, `1y`), an ISO-ish date, and
an ISO-ish timestamp. A bare date is local midnight, with `endOfDay` extending it to
23:59:59.999 for upper bounds — parsing it as UTC would silently shift the boundary by
the machine's offset. A bare number is rejected with a hint instead of being handed to
`Date.parse`, which would otherwise read `"4"` as 2001-04-01.

## Read-only guarantee

No module in this plugin opens a session file for writing, and no code path calls a
persistence write method. The only writes are the plugin's own `config.json`, the
derived index, and files produced by an explicit `export`.
