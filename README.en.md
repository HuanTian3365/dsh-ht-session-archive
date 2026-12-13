<div align="center">

# dsh-ht-session-archive

[![npm](https://img.shields.io/npm/v/@huantian%2Fdsh-ht-session-archive?logo=npm&label=npm)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)
[![downloads](https://img.shields.io/npm/dm/@huantian%2Fdsh-ht-session-archive?label=downloads)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)
[![license](https://img.shields.io/npm/l/@huantian%2Fdsh-ht-session-archive)](LICENSE)
[![release](https://img.shields.io/github/v/release/HuanTian3365/dsh-ht-session-archive?label=release)](https://github.com/HuanTian3365/dsh-ht-session-archive/releases)
![platform](https://img.shields.io/badge/platform-Windows%20%7C%20macOS%20%7C%20Linux-4B32C3)
[![node](https://img.shields.io/node/v/@huantian%2Fdsh-ht-session-archive)](https://www.npmjs.com/package/@huantian/dsh-ht-session-archive)

Read-only tools that let a DSH agent search, read, outline, and export past sessions on this machine — across workspaces, across projects, and across the conversation you had three weeks ago.

[中文](README.md) · [Changelog](CHANGELOG.md) · [Architecture](docs/architecture.en.md)

</div>

## About

Session records have always been sitting in `~/.dsh/sessions`, but answering "how did we fix that last time" meant hand-rolling a reader on the spot. This plugin turns that into two tools: `session_archive` for searching, reading, outlining and exporting, and `session_archive_config` for the on/off switch and the search window.

Every action is read-only, and no data leaves the machine.

## Getting started

### From npm (recommended)

```sh
dsh plugin --profile <profile> add @huantian/dsh-ht-session-archive
```

Replace `<profile>` with your profile name (`desktop` for the Desktop app, usually `web` for `dsh web`).

Zero dependencies, no install scripts, no build step.

### From GitHub

```sh
dsh plugin --profile <profile> add github:HuanTian3365/dsh-ht-session-archive
```

Useful for tracking the latest commits.

### From a local checkout (link)

```sh
dsh plugin --profile <profile> add link:<absolute path to this repo>
```

For development: source and runtime share one directory, so a code change only needs a plugin reload.

> ⚠️ A linked directory is held by a file watcher and **cannot be renamed in place**. To move it, uninstall, move, and reinstall.

### After installing

Confirm `dsh-ht-session-archive` is enabled under **Settings → Plugins**. The tools appear in the agent's tool list immediately, with no restart.

The skill is registered by the package itself, so it shows up in the skill catalog from **any** workspace — you do not need to open this repository.

## Usage

### Configuration

| Setting | Default | Meaning |
|---|---|---|
| `allowArchiveSearch` | `true` | When `false`, every reading action refuses. The config tool stays available so the switch can be turned back on |
| `searchWindow` | `"365d"` | Default lower bound on last activity for `find` and `list`. Accepts `365d`, `1y`, `12h`, or `"none"`. An explicit `since` always wins |
| `useIndex` | `true` | Whether `find` answers from the derived full-text index. `false` forces the slower log scan |
| `indexToolResults` | `false` | Whether tool output is indexed too. Bigger index, rebuilt on the next search |

Settings live in the plugin's own `config.json`, isolated from the shared DSH credential store — one malformed key cannot stop DSH from starting.

```text
session_archive_config { action: "get" }
session_archive_config { action: "set", allowArchiveSearch: false }
session_archive_config { action: "reset" }
```

### A typical task

Real questions, and the call that answers them:

```text
"Which session did I change that timeout setting in last Wednesday?"
  → find { query: "timeout config", since: "7d" }

"What sessions does this project have?"
  → list { workspace: "<workspace>", limit: 30 }

"That discussion last Tuesday afternoon — how did we settle the timeout question?"
  → timeline { since: "2026-11-24 00:00", until: "2026-11-25 03:00" }
  → read { session: "<hit id>", fromSeq: <seq> }

"Did that read finish, or was it cut off?"
  → the trailer says which: `[end of session at seq N]`
    or `[end of the requested range at seq N; later entries exist…]`

"Export these sessions into one record"
  → export { session: "id1,id2", format: "markdown" }
```

Every `timeline` line carries a `[session:seq]` anchor you can feed straight into `read` — not an unverifiable summary.

## Features

### One tool, seven actions

`session_archive` has a single entry point; `action` decides the job.

| `action` | Purpose | Main parameters |
|---|---|---|
| `find` | Full-text search; returns the best sessions with excerpts | `query`, `workspace`, `since`/`until`, `roles`, `regex`, `limit` |
| `list` | Lists sessions, newest activity first | `query` (title/id filter), `workspace`, `since`/`until`, `createdSince`/`createdUntil` |
| `timeline` | Folds several sessions in a range into one anchored chronological stream | `since`/`until`, `workspace`, `maxSessions`, `maxEvents`, `includeAssistant` |
| `read` | Reads messages as a compact transcript | `session`, `fromSeq`/`toSeq`, `fromTurn`/`toTurn`, `roles` |
| `outline` | One line per turn: time span, steps, tool histogram, first text | `session`, `fromTurn`/`toTurn` |
| `export` | Writes markdown / json / jsonl | `session`, `format`, `path`, `roles` |
| `workspaces` | Lists working directories with session counts and last activity | — |

`session` accepts a full id, a unique id prefix, or a title substring. An ambiguous reference **returns the candidates instead of guessing**. Several references can be comma-separated, so `read`, `outline`, and `export` work on a batch at once.

`roles` decides what an export contains. The default is conversation text only (`user,assistant`); tool calls and tool output in a markdown export require an explicit `roles: "all"` (or `tool` named in `roles`). `json` and `jsonl` are complete-record formats and are not filtered.

### Two time axes

"When a session was created" and "when it was last touched" are often different things, so there are two sets of parameters:

- `since` / `until` — by **last activity**
- `createdSince` / `createdUntil` — by **creation time**

`createdSince` alone finds sessions opened this week; `since` alone finds sessions still active this week even if they were created in August.

### A second tool for settings

`session_archive_config` reads and writes four settings. A change applies to the next call — no reload, no restart.

### A bundled skill: `ht-session-timeline-review`

The package ships a skill that tells the agent *how* to reconstruct history:

- circle the range, then **dispatch a subagent that inherits no context**, so it cannot explain the past using what is known now
- every conclusion carries a `[session:seq]` anchor that can be checked against the original
- it is allowed to write "unverified" — which is what keeps it honest instead of inventive
- keep the original wording; do not soften it into "the user expressed dissatisfaction"

That is the difference from a plain history tool: **the tool declares what can be queried, the skill declares how to investigate.**

## How it works

### Where the data comes from

Sessions are read through `ctx.sessionPersistence`, titles through `ctx.sessionProjectionCache` when that service is mounted. Both are Harness services; storage details (jsonl, zstd framing, version migration) stay inside the Harness, and this plugin neither parses nor assumes them.

### The full-text index

`find` maintains a private SQLite FTS5 index:

- Chinese is indexed as overlapping character bigrams, English as words, so one index answers both languages — including two-character queries (`归档`, `插件`) and two-letter ones (`VM`, `AI`)
- Measured on 637 sessions / 95.7 MB with tool output excluded: about 70 MB of database, roughly 30 s for the first build, and about 1 ms per query afterwards
- The index is **derived and disposable**: delete the file and the next search rebuilds it in the background while answering that one call from the scanning path

The first search is slow because the index does not exist yet. That call starts the build behind it and says so plainly instead of letting you guess:

```text
34 session(s) matched "虚拟机" — 34 full, 0 partial — scanned 400/639 … in 4s
(building the full-text index in the background right now — this answer came from
reading the session logs, which is the slow path; repeat the search once it
finishes and it will answer from the index in milliseconds)
```

### Fallback

`find` scans logs instead of using the index when `node:sqlite` is unavailable (Node older than 22.5), the index is unreadable or still building, the query is a regular expression, or tool results were requested that were never indexed. The result header states which path answered.

## Privacy and safety

- **Read-only.** None of the seven actions writes, modifies, or deletes session data. `export` only writes a new file where you ask.
- **Nothing leaves the machine.** No network requests, no telemetry, no uploads. Searching and indexing are entirely local.
- **The index is a local file.** Delete it any time; it rebuilds itself.
- **It can be switched off entirely.** With `allowArchiveSearch: false` every reading action refuses — useful when lending the machine out or when an agent should not be able to dig through history.
- **Exports never overwrite.** An explicit `path` that already exists is refused rather than silently replaced.

## Limitations

- The full-text index needs Node 22.5 or newer (`node:sqlite`). Older versions still work, but `find` can only scan, which is noticeably slower on a large corpus.
- Regular-expression queries in `find` do not use the index.
- Tool output is not indexed by default; enabling `indexToolResults` grows the index considerably and triggers a rebuild.
- A session's "last activity" comes from its log file timestamp. Batch metadata writes (such as a session end marker) can push it slightly past the real last exchange, so a very narrow window can occasionally select a session with nothing to show inside it — `timeline` says so explicitly instead of returning a silent empty result.
- `roles` selects which roles are read (`user`, `assistant`, `tool`, `reasoning`, `injected`, `all`). Reasoning is hidden by default.
- This plugin does not interpret, summarise, or judge session content. It retrieves and presents; judgement stays with you and the agent.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| The first `find` is slow | The index is being built. The result says so; afterwards the same query takes milliseconds |
| Searches always scan | Check the Node version (needs ≥22.5), whether `useIndex` is `false`, and whether the query is a regex |
| Old sessions are missing | `searchWindow` defaults to 365 days. Pass `since` explicitly or set it to `"none"` |
| Every action reports being disabled | `allowArchiveSearch` is `false`. Turn it back on with `session_archive_config` |
| A session reference is ambiguous | Pass the full id, or pick from the returned candidates |
| The skill is not in the catalog | Confirm the plugin is enabled. A profile without the skill service keeps both tools but has no skill catalog |

## Contributing

Issues and bug reports: <https://github.com/HuanTian3365/dsh-ht-session-archive/issues>

Implementation notes for maintainers live in [`docs/architecture.en.md`](docs/architecture.en.md) ([中文](docs/architecture.md)).

## License

MIT, see [LICENSE](LICENSE).

## Sponsor

If this plugin saved you some time, you can buy the author a coffee.

WeChat: scan the QR code to send a tip.

![WeChat payment QR code](assets/wechat.png)

Alipay: scan the QR code to send a tip.

![Alipay payment QR code](assets/alipay.jpg)
