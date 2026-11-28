/**
 * The model-facing tool definition: schema, description, and action dispatch.
 *
 * Kept separate from `apply` so the entry file stays a manifest, and separate
 * from the action modules so a parameter rename is a one-file change.
 */

import { runList, runWorkspaces } from './actions/browse.js'
import { runExport } from './actions/export.js'
import { runFind } from './actions/find.js'
import { runOutline, runRead } from './actions/read.js'
import { runTimeline } from './actions/timeline.js'
import { ACTIONS } from './constants.js'
import { callerCwd } from './paths.js'
import { ensureSettings } from './settings.js'

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const TOOL_DESCRIPTION =
  'Browse DeepSeek Harness session history on this machine, across workspaces. '
  + 'action=find locates sessions from a description or keywords; list filters sessions by workspace, title, or time; '
  + 'timeline merges several sessions into one chronological stream of anchored events; '
  + 'read returns messages of one or several sessions; outline summarizes their turns; export writes a transcript file; '
  + 'workspaces lists project directories. Use find first, then read or outline the hits; use timeline when the question spans sessions. '
  + 'find and list are bounded by the configured searchWindow unless you pass since; '
  + 'use session_archive_config to inspect or change that and the allowArchiveSearch switch.'

const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'Operation to perform.',
    },
    query: {
      type: 'string',
      description: 'find: words describing the content; every word must match, CJK phrases rank by overlap. '
        + 'list: substring filter on title, working directory, or session id.',
    },
    session: {
      type: 'string',
      description: 'read/outline/export target: full id, unique id prefix, or title substring. '
        + 'Comma-separate several to read, outline, or export them together.',
    },
    workspace: {
      type: 'string',
      description: 'Only sessions whose working directory contains this text.',
    },
    since: {
      type: 'string',
      description: 'Lower bound on last activity: ISO date (2026-11-01) or relative span (90m, 12h, 7d, 3w).',
    },
    until: {
      type: 'string',
      description: 'Upper bound on last activity, same forms as since.',
    },
    createdSince: {
      type: 'string',
      description: 'list: lower bound on session creation time, same forms as since. Browsing an earlier month needs this, because since/until filter last activity and a touched file has a recent one.',
    },
    createdUntil: {
      type: 'string',
      description: 'list: upper bound on session creation time, same forms as since.',
    },
    limit: {
      type: 'integer',
      description: 'Maximum sessions returned by list or find (default 20, max 100).',
    },
    scanLimit: {
      type: 'integer',
      description: 'find: maximum sessions inspected, newest first (default 400; 0 inspects all).',
    },
    maxChars: {
      type: 'integer',
      description: 'read/outline: approximate output budget in characters (default 8000, max 60000).',
    },
    roles: {
      type: 'string',
      description: 'read/find/export: comma list of user, assistant, tool, reasoning, injected, or all (default user,assistant). "reasoning" adds assistant thinking, "injected" adds harness-inserted turns, "tool" adds tool calls and their output. In find this picks which text may match — pass "user" to search only what the human typed, because assistant text often quotes it.',
    },
    maxSessions: {
      type: 'integer',
      description: 'timeline: sessions to read at most (default 40, max 200). When a range is too wide the earliest sessions are read and the rest are reported as unread.',
    },
    maxEvents: {
      type: 'integer',
      description: 'timeline: turn lines to emit at most (default 150, max 500).',
    },
    includeAssistant: {
      type: 'boolean',
      description: 'timeline: add one line of assistant text per turn (default false, user side only).',
    },
    fromSeq: { type: 'integer', description: 'read/export: first event sequence to include.' },
    toSeq: { type: 'integer', description: 'read/export: last event sequence to include.' },
    fromTurn: { type: 'integer', description: 'read/outline/export: first turn to include.' },
    toTurn: { type: 'integer', description: 'read/outline/export: last turn to include.' },
    format: {
      type: 'string',
      enum: ['markdown', 'json', 'jsonl'],
      description: 'export: markdown transcript (default), structured json, or raw event jsonl.',
    },
    path: {
      type: 'string',
      description: 'export: target file or directory; defaults to <cwd>/session-exports/. Nothing is ever overwritten: a generated file name gets -2, -3 and so on when taken, while a name you spell out reports the conflict.',
    },
    regex: {
      type: 'boolean',
      description: 'find: treat query as a JavaScript regular expression.',
    },
  },
  required: ['action'],
}

/** Register the session archive tool on a plugin context. */
export function registerSessionArchiveTool(ctx, settings, state) {
  ctx.tools.register({
    name: 'session_archive',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const input = args && typeof args === 'object' ? args : {}
      const action = String(input.action || '')
      if (!ACTIONS.includes(action)) {
        throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
      }
      const config = await ensureSettings(state, settings)
      if (!config.allowArchiveSearch) {
        throw new Error(
          'Reading archived sessions is disabled by this plugin\'s configuration (allowArchiveSearch: false). '
          + 'Enable it with session_archive_config { action: "set", allowArchiveSearch: true }.',
        )
      }
      const signal = exec?.signal
      const cwd = callerCwd(exec)
      switch (action) {
        case 'workspaces': return runWorkspaces(ctx, state, input, signal)
        case 'list': return runList(ctx, state, input, signal, settings, config)
        case 'find': return runFind(ctx, state, input, signal, settings, config)
        case 'timeline': return runTimeline(ctx, state, input, signal)
        case 'read': return runRead(ctx, state, input, signal, settings)
        case 'outline': return runOutline(ctx, state, input, signal, settings)
        case 'export': return runExport(ctx, state, input, signal, settings, cwd)
        default: throw new Error(`unsupported action "${action}"`)
      }
    },
  })
}
