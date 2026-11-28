/**
 * `session_archive_config` — read and change this plugin's persisted settings.
 *
 * Registered as its own tool, outside the gate that `allowArchiveSearch` closes:
 * turning archive access off must never lock away the switch that turns it back
 * on.
 */

import { DEFAULT_CONFIG, modifyConfig, normalizeWindow } from './local-config.js'
import { ensureSettings, invalidateSettings } from './settings.js'
import { parseWhen } from './time.js'
import { fmtTime } from './util.js'

const ACTIONS = ['get', 'set', 'reset']

const TEXT_OUTPUT = {
  schema: { type: 'string' },
  render: (_args, value) => [{ type: 'text', text: value }],
}

const TOOL_DESCRIPTION =
  'Read or change the configuration of the session_archive plugin. '
  + 'action=get shows the effective settings and the file they come from; '
  + 'action=set updates allowArchiveSearch (may the agent read archived sessions at all) '
  + 'and/or searchWindow (default lower bound on last activity, e.g. 365d, 1y, 12h, or "none" for no limit); '
  + 'action=reset restores the defaults. A change applies to the next tool call immediately.'

const PARAMETERS = {
  type: 'object',
  properties: {
    action: {
      type: 'string',
      enum: ACTIONS,
      description: 'Operation to perform.',
    },
    allowArchiveSearch: {
      type: 'boolean',
      description: 'set: whether the agent may read archived sessions. false refuses find/list/read/outline/export/workspaces.',
    },
    searchWindow: {
      type: 'string',
      description: 'set: default lower bound on last activity as a span (365d, 1y, 12h), or "none" to remove the limit.',
    },
    useIndex: {
      type: 'boolean',
      description: 'set: whether find answers from the full-text index. false forces the slower log scan.',
    },
    indexToolResults: {
      type: 'boolean',
      description: 'set: whether tool output is indexed as well. Larger index; the next search rebuilds it.',
    },
  },
  required: ['action'],
}

/** Render the effective settings plus where they came from. */
function describe(state, value) {
  const lines = []
  lines.push(`${state.settings.file} (${state.settings.exists ? 'exists' : 'not created yet'})`)
  lines.push('')
  lines.push(`allowArchiveSearch: ${value.allowArchiveSearch}`)
  if (value.searchWindow) {
    const since = parseWhen(value.searchWindow, Date.now(), 'searchWindow')
    lines.push(`searchWindow: ${value.searchWindow}${since === undefined ? '' : `  (sessions active since ${fmtTime(since)})`}`)
  } else {
    lines.push('searchWindow: none  (no time limit)')
  }
  lines.push(`useIndex: ${value.useIndex}${value.useIndex ? '' : '  (find always scans logs)'}`)
  lines.push(`indexToolResults: ${value.indexToolResults}${value.indexToolResults ? '  (larger index)' : '  (tool output is not searchable)'}`)
  lines.push('')
  lines.push(`defaults: allowArchiveSearch=${DEFAULT_CONFIG.allowArchiveSearch}, searchWindow=${DEFAULT_CONFIG.searchWindow},`
    + ` useIndex=${DEFAULT_CONFIG.useIndex}, indexToolResults=${DEFAULT_CONFIG.indexToolResults}`)
  if (state.settings.overridden.length > 0) {
    lines.push(`overridden by the plugin row (not the file): ${state.settings.overridden.join(', ')}`)
  }
  for (const problem of state.settings.problems) lines.push(`warning: ${problem}`)
  return lines.join('\n')
}

export function registerSessionConfigTool(ctx, rowConfig, state) {
  ctx.tools.register({
    name: 'session_archive_config',
    description: TOOL_DESCRIPTION,
    parameters: PARAMETERS,
    output: TEXT_OUTPUT,
    isConcurrencySafe: () => false,
    async execute(args) {
      const input = args && typeof args === 'object' ? args : {}
      const action = String(input.action || '')
      if (!ACTIONS.includes(action)) {
        throw new Error(`action must be one of ${ACTIONS.join(', ')}`)
      }

      if (action === 'get') {
        const value = await ensureSettings(state, rowConfig)
        return describe(state, value)
      }

      const patch = {}
      const BOOLEAN_FIELDS = ['allowArchiveSearch', 'useIndex', 'indexToolResults']
      if (action === 'reset') {
        patch.allowArchiveSearch = DEFAULT_CONFIG.allowArchiveSearch
        patch.searchWindow = DEFAULT_CONFIG.searchWindow
        patch.useIndex = DEFAULT_CONFIG.useIndex
        patch.indexToolResults = DEFAULT_CONFIG.indexToolResults
      } else {
        for (const field of BOOLEAN_FIELDS) {
          if (input[field] === undefined) continue
          if (typeof input[field] !== 'boolean') throw new Error(`${field} must be true or false`)
          patch[field] = input[field]
        }
        if (input.searchWindow !== undefined) {
          patch.searchWindow = normalizeWindow(input.searchWindow)
        }
        if (Object.keys(patch).length === 0) {
          throw new Error(`set requires at least one of ${[...BOOLEAN_FIELDS, 'searchWindow'].join(', ')}`)
        }
      }

      const result = await modifyConfig((document) => Object.assign(document, patch))
      invalidateSettings(state)

      const changed = Object.keys(patch)
      const lines = [`${action === 'reset' ? 'restored the defaults for' : 'updated'}: ${changed.join(', ')}`]
      lines.push(`${result.file}`)
      lines.push('')
      lines.push(`allowArchiveSearch: ${result.config.allowArchiveSearch}`)
      lines.push(`searchWindow: ${result.config.searchWindow === null ? 'none  (no time limit)' : result.config.searchWindow}`)
      lines.push(`useIndex: ${result.config.useIndex}`)
      lines.push(`indexToolResults: ${result.config.indexToolResults}`)
      for (const problem of result.problems) lines.push(`warning: ${problem}`)
      if (patch.indexToolResults !== undefined) {
        lines.push('')
        lines.push('the index is rebuilt on the next find, which takes longer once.')
      }
      if (Object.keys(rowConfig || {}).some((key) => key === 'allowArchiveSearch' || key === 'searchWindow' || key === 'useIndex' || key === 'indexToolResults')) {
        lines.push('')
        lines.push('note: the plugin row also pins these settings, so it still wins until you change it in the profile.')
      }
      return lines.join('\n')
    },
  })
}
