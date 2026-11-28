/**
 * Runtime view of the persisted configuration.
 *
 * Read lazily on first use and cached for the plugin instance, so the settings
 * tool takes effect on the next call without a module reload. Values supplied on
 * the plugin row (`allowArchiveSearch`, `searchWindow`) win over the file, which
 * is how a test harness or a one-off profile can pin the behaviour.
 */

import { configFilePath, normalizeWindow, readConfig } from './local-config.js'

/** @returns {{ loaded: boolean, file: string, exists: boolean, value: null | { allowArchiveSearch: boolean, searchWindow: string | null }, problems: string[], overridden: string[] }} */
export function createSettingsState() {
  return {
    loaded: false,
    file: configFilePath(),
    exists: false,
    value: null,
    problems: [],
    overridden: [],
  }
}

/** Row-level overrides are accepted in the same shapes the file accepts. */
function applyOverrides(value, rowConfig, problems, overridden) {
  if (typeof rowConfig.allowArchiveSearch === 'boolean') {
    value.allowArchiveSearch = rowConfig.allowArchiveSearch
    overridden.push('allowArchiveSearch')
  }
  if (typeof rowConfig.useIndex === 'boolean') {
    value.useIndex = rowConfig.useIndex
    overridden.push('useIndex')
  }
  if (typeof rowConfig.indexToolResults === 'boolean') {
    value.indexToolResults = rowConfig.indexToolResults
    overridden.push('indexToolResults')
  }
  if (rowConfig.searchWindow !== undefined) {
    try {
      value.searchWindow = normalizeWindow(rowConfig.searchWindow, 'plugin row searchWindow')
      overridden.push('searchWindow')
    } catch (error) {
      problems.push(`${/** @type {Error} */ (error).message} Using the file value instead.`)
    }
  }
  return value
}

/**
 * The effective settings, reading the file at most once per instance.
 * @param {{ settings: ReturnType<typeof createSettingsState> }} state
 * @param {Record<string, unknown>} rowConfig the plugin row configuration
 */
export async function ensureSettings(state, rowConfig) {
  const cache = state.settings
  if (cache.loaded && cache.value) return cache.value
  const read = await readConfig()
  const problems = [...read.problems]
  const overridden = []
  const value = applyOverrides({ ...read.config }, rowConfig || {}, problems, overridden)
  cache.loaded = true
  cache.file = read.file
  cache.exists = read.exists
  cache.value = value
  cache.problems = problems
  cache.overridden = overridden
  return value
}

/** Drop the cache so the next call re-reads the file. */
export function invalidateSettings(state) {
  state.settings.loaded = false
  state.settings.value = null
}
