/**
 * The bundled `ht-session-timeline-review` skill.
 *
 * Why this skill ships inside the package instead of living in a directory:
 *
 *   - `~/.dsh/skills` is visible everywhere but belongs to the machine, not to
 *     this plugin, so it would have to be copied by hand and would drift from
 *     the tools it documents.
 *   - `<project>/.dsh/skills` travels with the repository, but a skill provider
 *     only scans it when the session's working directory is inside that project.
 *     Reviewing history is exactly the task that arrives from some other
 *     workspace, so that restriction defeats the purpose.
 *
 * Registering a provider from the package itself gives both: the skill travels
 * with the code, and every session on the machine can see it.
 *
 * `BUNDLED_SKILL_RANK` is inlined from `@deepseek-ai/dsh-skill` (value 600) so
 * this package does not take a dependency on the skill service it merely
 * contributes to.
 */

import { readFile } from 'node:fs/promises'
import { dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

export const SKILL_NAME = 'ht-session-timeline-review'

/** Rank for a skill that ships with its own plugin; see `@deepseek-ai/dsh-skill`. */
const BUNDLED_SKILL_RANK = 600

const ASSETS_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'assets')
const SKILL_DIRECTORY = join(ASSETS_ROOT, SKILL_NAME)
const SKILL_FILE = join(SKILL_DIRECTORY, 'SKILL.md')
/** Slash-separated for the skill registry, which treats it as a resource path. */
const RESOURCE_BASE = SKILL_DIRECTORY.split(sep).join('/')

const PROVIDER_NAME = 'dsh-ht-session-archive'

/** Read the frontmatter `description` and the body from the packaged SKILL.md. */
function parseSkill(raw) {
  const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/u.exec(raw)
  if (frontmatter?.[1] === undefined) return { description: '', content: raw.trim() }
  const description = /^description:[ \t]*(.+)$/mu.exec(frontmatter[1])?.[1]
    ?.trim()
    .replace(/^(['"])([\s\S]*)\1$/u, '$2')
    ?? ''
  return { description, content: raw.slice(frontmatter[0].length).trim() }
}

async function readSkill() {
  try {
    return parseSkill(await readFile(SKILL_FILE, 'utf8'))
  } catch {
    // A missing or unreadable asset must not break the tools; the skill simply
    // stays out of the catalog.
    return null
  }
}

function summaryOf(description) {
  return {
    name: SKILL_NAME,
    description,
    invocation: { modelInvocable: true, userInvocable: true },
    provider: PROVIDER_NAME,
    source: 'bundled',
  }
}

/**
 * Register the packaged skill with the harness skill registry.
 *
 * `skills` is injected as an optional capability: a profile without the skill
 * service keeps the archive tools and simply has no skill catalog.
 *
 * @param {object} ctx cordis context
 */
export function registerSkillProvider(ctx) {
  // `inject` is how a plugin depends on an optional service without making it
  // required. A context without it — an older host, or a test double that only
  // fakes `tools` — simply gets no skill catalog.
  if (typeof ctx?.inject !== 'function') return
  ctx.inject(['skills'], (scoped) => {
    scoped.effect(() => scoped.skills.registerProvider(() => ({
      name: PROVIDER_NAME,
      async list() {
        const skill = await readSkill()
        if (!skill) return { candidates: [], complete: true }
        return {
          candidates: [{
            ...summaryOf(skill.description),
            rank: BUNDLED_SKILL_RANK,
            resourceBase: { kind: 'directory', path: RESOURCE_BASE },
            locator: SKILL_FILE,
          }],
          complete: true,
        }
      },
      async get(candidate) {
        const skill = await readSkill()
        if (!skill) return undefined
        const { rank: _rank, locator: _locator, ...summary } = candidate
        return { ...summary, content: skill.content }
      },
    })))
  })
}
