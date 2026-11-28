/**
 * dsh-ht-session-archive — model-facing tools to search, read, outline, and
 * export DeepSeek Harness session logs on this machine, across workspaces.
 *
 * Data comes from `ctx.sessionPersistence` (the durable session store) and,
 * when mounted, `ctx.sessionProjectionCache` for zero-I/O titles.
 *
 * Layout:
 *   src/tool.js          session_archive: schema and action dispatch
 *   src/tool-config.js   session_archive_config: read and change the settings
 *   src/settings.js      runtime view of the persisted configuration
 *   src/local-config.js  the config.json document this plugin owns
 *   src/constants.js     limits and cache bounds
 *   src/store.js         session listing, event reading, both caches
 *   src/extract.js       event log → entries and turns
 *   src/resolve.js       the `session` argument → resolved sessions
 *   src/render.js        read/outline/export renderers
 *   src/matcher.js       find query matching and snippets
 *   src/paths.js         workspace filter, caller cwd, export paths
 *   src/actions/         one module per action group
 */

import { createState } from './src/store.js'
import { registerSkillProvider } from './src/skill-provider.js'
import { registerSessionArchiveTool } from './src/tool.js'
import { registerSessionConfigTool } from './src/tool-config.js'

/** Cordis plugin name used by Loader diagnostics. */
export const name = 'dsh-ht-session-archive'

/** Capability services required by the tools. */
export const inject = ['tools', 'sessionPersistence']

/** Register the archive tools. */
export function apply(ctx, config) {
  const settings = config && typeof config === 'object' ? config : {}
  const state = createState()
  registerSessionArchiveTool(ctx, settings, state)
  registerSessionConfigTool(ctx, settings, state)
  registerSkillProvider(ctx)
}
