/**
 * Persisted configuration for this plugin.
 *
 *   `<harness home>/local-plugins-data/dsh-ht-session-archive/config.json`
 *
 * The harness home is `$DSH_HOME`, falling back to `<os home>/.dsh` — the same
 * rule `@deepseek-ai/dsh-home-paths` applies — so the path follows the machine
 * and the user instead of naming one.
 *
 * Two settings live here:
 *
 *   allowArchiveSearch   whether the agent may read archived sessions at all.
 *                        `false` refuses every reading action; the configuration
 *                        tool stays reachable so the switch can be flipped back.
 *   searchWindow         default lower bound on last activity, as a span
 *                        (`365d`, `1y`, `12h`), or `null` for no bound.
 *
 * A malformed document degrades to the defaults and reports why. It must never
 * take the tools down: the configuration tool is the only way to repair a bad
 * file, so it cannot be blocked by one.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Plugin namespace; matches the package name and the directory under `local-plugins-data/`. */
export const PLUGIN_ID = 'dsh-ht-session-archive'

/** Root of the local-plugin data area under the harness home. */
export const LOCAL_ROOT = 'local-plugins-data'

/** File name inside the plugin's namespace. */
const CONFIG_FILENAME = 'config.json'

/** Layout version of the document; bumped only when the shape changes incompatibly. */
const DOCUMENT_VERSION = 1

/** Values used when the file is absent, unreadable, or a field is unusable. */
export const DEFAULT_CONFIG = Object.freeze({
  allowArchiveSearch: true,
  searchWindow: '365d',
  useIndex: true,
  indexToolResults: false,
})

/** Spans accepted for `searchWindow`, plus the words that mean "no window". */
const WINDOW_SPAN = /^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks|y|yr|yrs)$/i
const WINDOW_NONE = /^(none|off|all|unlimited|false|0)$/i

/**
 * Expand the `~`, `~/` and `~\` prefixes the harness home resolver also accepts.
 * @param {string} path
 */
function expandHome(path) {
  if (path === '~') return homedir()
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homedir(), path.slice(2))
  return path
}

/**
 * Resolve the harness home the way the rest of DSH does: an explicit `$DSH_HOME`
 * wins, a blank one counts as unset, and the default is `<os home>/.dsh`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} absolute harness home
 */
export function resolveHarnessHome(env = process.env) {
  const configured = typeof env?.DSH_HOME === 'string' ? env.DSH_HOME.trim() : ''
  return resolve(expandHome(configured.length > 0 ? configured : join(homedir(), '.dsh')))
}

/** Absolute path of this plugin's data directory, whether or not it exists yet. */
export function pluginDataDirectory(env = process.env) {
  return join(resolveHarnessHome(env), LOCAL_ROOT, PLUGIN_ID)
}

/** Absolute path of this plugin's configuration file. */
export function configFilePath(env = process.env) {
  return join(pluginDataDirectory(env), CONFIG_FILENAME)
}

/** Absolute path of the derived full-text index this plugin owns. */
export function indexPath(env = process.env) {
  return join(pluginDataDirectory(env), 'index.db')
}

/**
 * Normalize one `searchWindow` value: a span string is kept as written, the
 * "no window" words become `null`, and anything else is a caller error.
 *
 * @param {unknown} value
 * @param {string} where description of the source, quoted in errors
 * @returns {string | null}
 */
export function normalizeWindow(value, where = 'searchWindow') {
  if (value === undefined || value === null) return null
  if (typeof value === 'boolean') {
    if (value === false) return null
    throw new Error(`${where} must be a span such as 365d or 1y, or "none" for no limit`)
  }
  const text = String(value).trim()
  if (text === '' || WINDOW_NONE.test(text)) return null
  if (WINDOW_SPAN.test(text)) return text.replace(/\s+/g, '')
  throw new Error(`${where} must be a span such as 365d, 12h or 1y, or "none" for no limit (got "${value}")`)
}

/**
 * Accept the document as written, collecting a note for every field that falls
 * back to its default instead of throwing. Unknown top-level fields are
 * preserved, so a field a later version adds survives a rewrite.
 *
 * @param {unknown} raw parsed JSON
 * @param {string} file path quoted in notes
 * @returns {{ config: { allowArchiveSearch: boolean, searchWindow: string | null }, problems: string[] }}
 */
function normalizeDocument(raw, file) {
  const problems = []
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      config: { ...DEFAULT_CONFIG },
      problems: [`${file} does not contain a JSON object; using the defaults.`],
    }
  }
  const source = /** @type {Record<string, unknown>} */ (raw)

  let allowArchiveSearch = DEFAULT_CONFIG.allowArchiveSearch
  if (source.allowArchiveSearch === undefined) {
    // Absent means "not configured yet", which is the documented default.
  } else if (typeof source.allowArchiveSearch === 'boolean') {
    allowArchiveSearch = source.allowArchiveSearch
  } else {
    problems.push(`${file}: allowArchiveSearch must be true or false; using the default (${DEFAULT_CONFIG.allowArchiveSearch}).`)
  }

  let searchWindow = normalizeWindow(DEFAULT_CONFIG.searchWindow)
  if (source.searchWindow === undefined) {
    // Absent means "not configured yet", which is the documented default.
  } else {
    try {
      searchWindow = normalizeWindow(source.searchWindow)
    } catch (error) {
      problems.push(`${file}: ${/** @type {Error} */ (error).message} Using the default (${DEFAULT_CONFIG.searchWindow}).`)
    }
  }

  let useIndex = DEFAULT_CONFIG.useIndex
  if (source.useIndex === undefined) {
    // Absent means "not configured yet", which is the documented default.
  } else if (typeof source.useIndex === 'boolean') {
    useIndex = source.useIndex
  } else {
    problems.push(`${file}: useIndex must be true or false; using the default (${DEFAULT_CONFIG.useIndex}).`)
  }

  let indexToolResults = DEFAULT_CONFIG.indexToolResults
  if (source.indexToolResults === undefined) {
    // Absent means "not configured yet", which is the documented default.
  } else if (typeof source.indexToolResults === 'boolean') {
    indexToolResults = source.indexToolResults
  } else {
    problems.push(`${file}: indexToolResults must be true or false; using the default (${DEFAULT_CONFIG.indexToolResults}).`)
  }

  return { config: { allowArchiveSearch, searchWindow, useIndex, indexToolResults }, problems }
}

/** Serialize with a stable key order so a hand edit and a tool write diff cleanly. */
function serialize(config) {
  return `${JSON.stringify({
    version: DOCUMENT_VERSION,
    allowArchiveSearch: config.allowArchiveSearch,
    searchWindow: config.searchWindow,
    useIndex: config.useIndex,
    indexToolResults: config.indexToolResults,
  }, null, 2)}\n`
}

/**
 * Read the configuration. An absent file is the documented default, not an
 * error; a malformed one keeps the defaults and reports the reason.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ file: string, exists: boolean, config: { allowArchiveSearch: boolean, searchWindow: string | null }, problems: string[] }>}
 */
export async function readConfig(env = process.env) {
  const file = configFilePath(env)
  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return { file, exists: false, config: { ...DEFAULT_CONFIG }, problems: [] }
    }
    return {
      file,
      exists: false,
      config: { ...DEFAULT_CONFIG },
      problems: [`${file} could not be read (${/** @type {Error} */ (error).message}); using the defaults.`],
    }
  }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return {
      file,
      exists: true,
      config: { ...DEFAULT_CONFIG },
      problems: [`${file} is not valid JSON (${/** @type {Error} */ (error).message}); using the defaults.`],
    }
  }
  const { config, problems } = normalizeDocument(parsed, file)
  return { file, exists: true, config, problems }
}

/**
 * Replace the document atomically: write a sibling temp file, then rename over
 * the target, so a crash mid-write cannot leave a half-written file behind.
 *
 * @param {{ allowArchiveSearch: boolean, searchWindow: string | null }} config
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<string>} the file written
 */
export async function writeConfig(config, env = process.env) {
  const file = configFilePath(env)
  await mkdir(dirname(file), { recursive: true })
  const temp = `${file}.${process.pid}.${Date.now()}.tmp`
  await writeFile(temp, serialize(config), { encoding: 'utf8' })
  await rename(temp, file)
  return file
}

/** Single write chain for this process, so two concurrent updates cannot clobber each other. */
let writeChain = Promise.resolve()

/**
 * Read, mutate, and write the configuration as one serialized step.
 * @param {(config: { allowArchiveSearch: boolean, searchWindow: string | null }) => any} mutate
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Promise<{ file: string, config: { allowArchiveSearch: boolean, searchWindow: string | null }, problems: string[] }>}
 */
export async function modifyConfig(mutate, env = process.env) {
  const run = writeChain.then(async () => {
    const { config, problems } = await readConfig(env)
    const next = await mutate({ ...config })
    const written = await writeConfig(next ?? config, env)
    const final = normalizeDocument(next ?? config, written)
    return { file: written, config: final.config, problems: [...problems, ...final.problems] }
  })
  writeChain = run.then(
    () => undefined,
    () => undefined,
  )
  return run
}
