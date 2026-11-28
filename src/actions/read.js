/** `read` and `outline`: the two budgeted views of one or more resolved sessions. */

import { DEFAULT_MAX_CHARS, MAX_MAX_CHARS } from '../constants.js'
import { renderOutlineSection, renderReadSection, parseRoles } from '../render.js'
import { resolveTargets } from '../resolve.js'
import { clampInt } from '../util.js'

/**
 * A rendered section smaller than this carries no useful information, so a
 * budget that cannot afford one section per session shows fewer sessions
 * instead of overrunning the caller's `maxChars`.
 */
const MIN_SECTION_BUDGET = 400

/**
 * Render as many targets as the budget can carry, splitting it evenly.
 *
 * `maxChars` is a hard ceiling; the previous per-section floor multiplied by the
 * session count could exceed it by a factor of ten or more.
 */
function renderSections(targets, maxChars, render) {
  const fits = Math.max(1, Math.floor(maxChars / MIN_SECTION_BUDGET))
  const shown = targets.slice(0, fits)
  const budget = Math.max(MIN_SECTION_BUDGET, Math.floor(maxChars / shown.length))
  const sections = shown.map(({ entry, extracted }) => render(entry, extracted, budget))
  if (shown.length < targets.length) {
    sections.push(`(${targets.length - shown.length} more session(s) not shown: maxChars ${maxChars} fits ${shown.length}. Raise maxChars or pass fewer sessions.)`)
  }
  return sections.join('\n\n')
}

export async function runRead(ctx, state, input, signal, settings) {
  const targets = await resolveTargets(ctx, state, input, signal)
  const maxChars = clampInt(input.maxChars, DEFAULT_MAX_CHARS, 500, MAX_MAX_CHARS)
  const roles = parseRoles(input.roles)
  const options = {
    includeReasoning: roles.reasoning,
    includeInjected: roles.injected,
    roles,
    fromSeq: Number.isFinite(input.fromSeq) ? Number(input.fromSeq) : -Infinity,
    toSeq: Number.isFinite(input.toSeq) ? Number(input.toSeq) : Infinity,
    fromTurn: Number.isFinite(input.fromTurn) ? Number(input.fromTurn) : -Infinity,
    toTurn: Number.isFinite(input.toTurn) ? Number(input.toTurn) : Infinity,
  }
  return renderSections(targets, maxChars, (entry, extracted, budget) => renderReadSection(entry, extracted, options, budget))
}

export async function runOutline(ctx, state, input, signal, settings) {
  const targets = await resolveTargets(ctx, state, input, signal)
  const maxChars = clampInt(input.maxChars, DEFAULT_MAX_CHARS, 500, MAX_MAX_CHARS)
  // `fromTurn`/`toTurn` used to be accepted and ignored here, which left an
  // outline of a long session permanently stuck on its first few turns.
  const options = {
    fromTurn: Number.isFinite(input.fromTurn) ? Number(input.fromTurn) : -Infinity,
    toTurn: Number.isFinite(input.toTurn) ? Number(input.toTurn) : Infinity,
  }
  return renderSections(targets, maxChars, (entry, extracted, budget) => renderOutlineSection(entry, extracted, budget, options))
}
