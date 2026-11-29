/**
 * Renderers: the budgeted `read` transcript, the budgeted `outline`, and the
 * three export formats.
 *
 * Every renderer stops near its character budget and prints the `fromSeq` the
 * caller needs to continue, so a large session never floods the context.
 */

import { metaLine } from './format.js'
import { clip, fmtTime, oneLine } from './util.js'

export function renderReadSection(entry, extracted, options, budget) {
  const { includeReasoning, includeInjected, roles, fromSeq, toSeq, fromTurn, toTurn } = options
  const selected = extracted.entries.filter((item) => {
    if (item.role === 'user' && item.injected && !includeInjected) return false
    if (item.role === 'user' && !roles.user) return false
    if (item.role === 'assistant' && item.kind === 'text' && !roles.assistant) return false
    if (item.role === 'assistant' && item.kind === 'tool-call' && !roles.assistant && !roles.tool) return false
    if (item.role === 'tool' && !roles.tool) return false
    if (item.kind === 'reasoning' && !includeReasoning) return false
    if (item.seq !== undefined) {
      if (item.seq < fromSeq || item.seq > toSeq) return false
    }
    if (item.turn !== undefined) {
      if (item.turn < fromTurn || item.turn > toTurn) return false
    }
    return true
  })

  const counts = countEntries(extracted.entries)
  const lines = []
  lines.push(`session ${entry.id}${extracted.title ? ` "${extracted.title}"` : ''}`)
  lines.push(metaLine(entry))
  lines.push(`${counts.user} user · ${counts.assistant} assistant text · ${counts.toolCall} tool calls · ${counts.reasoning} reasoning`
    + ` (${includeReasoning ? 'reasoning shown' : 'reasoning hidden'}; roles ${roles.list})`)
  if (selected.length === 0) {
    lines.push('No message matched the requested range or roles.')
    return lines.join('\n')
  }
  lines.push('')

  const visible = collapseToolCalls(selected)
  let used = lines.join('\n').length
  let truncatedAt
  let lastSeq
  for (const item of visible) {
    const block = renderEntry(item, includeReasoning)
    if (!block) continue
    const remaining = budget - used
    if (block.length > remaining) {
      if (remaining > 400) {
        lines.push(`${block.slice(0, remaining)}\n[message truncated at seq ${item.seq}; ${block.length} chars total — continue with fromSeq:${item.seq}]`)
      } else {
        lines.push(`[output capped near ${budget} chars — continue with fromSeq:${item.seq} or narrow fromTurn/toTurn]`)
      }
      truncatedAt = item.seq
      break
    }
    lines.push(block)
    used += block.length + 1
    lastSeq = item.seq
  }
  if (truncatedAt === undefined && lastSeq !== undefined) {
    // `toSeq`/`toTurn` are a caller-chosen window, not the end of the session.
    // Reporting "end of session" for them told a reader the log stopped at seq
    // 515 when 170 later events existed — enough to reverse a conclusion about
    // whether anyone replied.
    lines.push(hasEntriesAfter(extracted.entries, toSeq, toTurn)
      ? `\n[end of the requested range at seq ${lastSeq}; later entries exist and are not shown — continue with fromSeq:${lastSeq + 1}]`
      : `\n[end of session at seq ${lastSeq}]`)
  }
  return lines.join('\n')
}

/** Whether the extraction holds entries beyond the caller's requested window. */
function hasEntriesAfter(entries, toSeq, toTurn) {
  const seqBound = Number.isFinite(toSeq)
  const turnBound = Number.isFinite(toTurn)
  if (!seqBound && !turnBound) return false
  return entries.some((item) => (seqBound && item.seq !== undefined && item.seq > toSeq)
    || (turnBound && item.turn !== undefined && item.turn > toTurn))
}

export function parseRoles(value) {
  const fallback = { user: true, assistant: true, tool: false, reasoning: false, injected: false, list: 'user,assistant' }
  if (value === undefined || value === null || value === '') return fallback
  const wanted = new Set(String(value).split(/[,\s]+/).filter(Boolean).map((item) => item.toLowerCase()))
  const all = wanted.has('all') || wanted.has('both')
  // `reasoning` and `injected` describe a *kind* of message, so asking for one
  // implies the role that carries it: reasoning rides on assistant messages and
  // injected turns are user messages.
  const reasoning = all || wanted.has('reasoning') || wanted.has('thinking')
  const injected = all || wanted.has('injected') || wanted.has('system')
  const roles = {
    user: all || wanted.has('user') || injected,
    assistant: all || wanted.has('assistant') || wanted.has('model') || reasoning,
    tool: all || wanted.has('tool') || wanted.has('tools'),
    reasoning,
    injected,
    list: [...wanted].join(',') || 'user,assistant',
  }
  if (!roles.user && !roles.assistant && !roles.tool) return fallback
  return roles
}

/** Collapse long runs of consecutive tool calls so they cannot crowd out message text. */
function collapseToolCalls(entries, limit = 6) {
  const out = []
  let index = 0
  while (index < entries.length) {
    if (entries[index].kind !== 'tool-call') {
      out.push(entries[index])
      index += 1
      continue
    }
    let end = index
    while (end < entries.length && entries[end].kind === 'tool-call') end += 1
    const run = entries.slice(index, end)
    if (run.length <= limit) {
      out.push(...run)
    } else {
      out.push(...run.slice(0, limit))
      out.push({ kind: 'tool-more', seq: run[limit].seq, text: `${run.length - limit} more tool call(s)` })
    }
    index = end
  }
  return out
}

function countEntries(entries) {
  const counts = { user: 0, assistant: 0, toolCall: 0, reasoning: 0, toolResult: 0 }
  for (const item of entries) {
    if (item.role === 'user') {
      if (!item.injected) counts.user += 1
    }
    else if (item.kind === 'text' && item.role === 'assistant') counts.assistant += 1
    else if (item.kind === 'tool-call') counts.toolCall += 1
    else if (item.kind === 'reasoning') counts.reasoning += 1
    else if (item.kind === 'tool-result') counts.toolResult += 1
  }
  return counts
}

function renderEntry(item, includeReasoning) {
  const stamp = item.time ? fmtTime(item.time) : ''
  if (item.role === 'user') {
    return `── [${item.seq}] user${stamp ? ` · ${stamp}` : ''}${item.source && item.source !== 'user' ? ` (${item.source})` : ''}\n${item.text.trim()}`
  }
  if (item.kind === 'text') {
    return `── [${item.seq}] assistant${stamp ? ` · ${stamp}` : ''}\n${item.text.trim()}`
  }
  if (item.kind === 'reasoning') {
    if (!includeReasoning) return ''
    return `── [${item.seq}] reasoning${stamp ? ` · ${stamp}` : ''}\n${item.text.trim()}`
  }
  if (item.kind === 'tool-call') {
    return `   ⚙ ${item.name} ${summarizeArgs(item.args)}`
  }
  if (item.kind === 'tool-result') {
    const text = String(item.text || '').replace(/\s+/g, ' ').trim()
    const head = clip(text, 160)
    return `   ↳ ${item.name} result${head ? `: ${head}` : ''}${text.length > 160 ? ` …(${text.length} chars)` : ''}`
  }
  if (item.kind === 'tool-more') {
    return `   … ${item.text}`
  }
  return ''
}

function summarizeArgs(args) {
  if (typeof args !== 'string' || !args) return ''
  try {
    const parsed = JSON.parse(args)
    const preferred = ['description', 'command', 'path', 'file_path', 'query', 'prompt', 'name', 'url', 'session']
    for (const key of preferred) {
      if (typeof parsed[key] === 'string' && parsed[key].trim()) return `· ${clip(parsed[key], 100)}`
    }
    const first = Object.entries(parsed).find(([, value]) => typeof value === 'string' && value.trim())
    if (first) return `· ${clip(first[1], 100)}`
    return `· ${clip(args, 100)}`
  } catch {
    return `· ${clip(args, 100)}`
  }
}

export function renderOutlineSection(entry, extracted, budget, options = {}) {
  const fromTurn = options.fromTurn ?? -Infinity
  const toTurn = options.toTurn ?? Infinity
  const lines = []
  lines.push(`session ${entry.id}${extracted.title ? ` "${extracted.title}"` : ''}`)
  lines.push(metaLine(entry))
  lines.push(`${extracted.turns.length} turns · ${extracted.entries.length} conversation entries`)
  lines.push('')
  let used = lines.join('\n').length
  let rendered = 0
  let capped = false
  for (const turn of extracted.turns) {
    if (turn.turn < fromTurn || turn.turn > toTurn) continue
    if (!turn.userText && !turn.assistantText && turn.steps === 0 && turn.tools.size === 0) continue
    const tools = [...turn.tools.entries()].sort((a, b) => b[1] - a[1]).map(([toolName, count]) => `${toolName}×${count}`).join(', ')
    const span = turn.start && turn.end ? `${fmtTime(turn.start)}–${fmtTime(turn.end).slice(11)}` : fmtTime(turn.start || turn.end)
    const parts = [`turn ${turn.turn}`, span, `${turn.steps} step(s)`]
    if (tools) parts.push(`tools: ${tools}`)
    const line = [`${parts.join(' · ')}`]
    if (turn.userText) line.push(`   user: ${oneLine(turn.userText, 160)}`)
    if (turn.assistantText) line.push(`   assistant: ${oneLine(turn.assistantText, 160)}`)
    const block = line.join('\n')
    if (used + block.length > budget) {
      // Always show at least one turn: an outline that renders nothing is
      // useless, and a header alone can already exceed a small budget.
      if (rendered === 0) {
        lines.push(block)
        lines.push(`[outline capped near ${budget} chars after turn ${turn.turn} — continue with fromTurn:${turn.turn + 1}]`)
        rendered += 1
      } else {
        lines.push(`[outline capped near ${budget} chars at turn ${turn.turn} — continue with fromTurn:${turn.turn}]`)
      }
      capped = true
      break
    }
    lines.push(block)
    used += block.length + 1
    rendered += 1
  }
  if (extracted.turns.length === 0) lines.push('(no turns recorded)')
  else if (rendered === 0 && !capped) lines.push('No turn matched the requested range.')
  return lines.join('\n')
}

export function toJsonPayload(entry, extracted, roles = { reasoning: false, injected: false }) {
  return {
    id: entry.id,
    title: extracted.title,
    workspace: entry.cwd,
    createdAt: entry.createdAt,
    lastActivity: entry.updatedAt,
    eventCount: entry.eventCount,
    turns: extracted.turns.map((turn) => ({
      turn: turn.turn,
      start: turn.start,
      end: turn.end,
      steps: turn.steps,
      tools: Object.fromEntries(turn.tools),
    })),
    messages: extracted.entries
      .filter((item) => roles.reasoning || item.kind !== 'reasoning')
      .filter((item) => roles.injected || !(item.role === 'user' && item.injected))
      .map((item) => ({
        seq: item.seq,
        time: item.time,
        role: item.role,
        kind: item.kind,
        name: item.name,
        callId: item.callId,
        args: item.args,
        turn: item.turn,
        text: item.text,
      })),
  }
}

export function renderMarkdown(entry, extracted, roles = { reasoning: false, injected: false }) {
  const lines = []
  lines.push(`# ${extracted.title || entry.id}`)
  lines.push('')
  lines.push(`- Session: \`${entry.id}\``)
  if (entry.cwd) lines.push(`- Workspace: \`${entry.cwd}\``)
  lines.push(`- Created: ${fmtTime(entry.createdAt)}`)
  lines.push(`- Last activity: ${fmtTime(entry.updatedAt)}`)
  if (entry.eventCount) lines.push(`- Events: ${entry.eventCount}`)
  lines.push(`- Turns: ${extracted.turns.length}`)
  lines.push('')
  let currentTurn
  for (const item of extracted.entries) {
    if (item.kind === 'reasoning' && !roles.reasoning) continue
    if (item.role === 'user' && item.injected && !roles.injected) continue
    // `roles` names the roles to include, so a markdown export has to honour it
    // for tool traffic too — otherwise asking for user+assistant still produced
    // the full tool transcript. json/jsonl stay unfiltered on purpose: those are
    // the complete-record formats, markdown is the readable one.
    if (item.kind === 'tool-call' && !roles.tool) continue
    if (item.kind === 'tool-result' && !roles.tool) continue
    if (item.turn !== undefined && item.turn !== currentTurn) {
      currentTurn = item.turn
      lines.push('', `## Turn ${currentTurn}`, '')
    }
    const stamp = item.time ? fmtTime(item.time) : ''
    if (item.role === 'user') {
      lines.push(`**user**${stamp ? ` · ${stamp}` : ''}`, '', item.text.trim(), '')
    } else if (item.kind === 'text') {
      lines.push(`**assistant**${stamp ? ` · ${stamp}` : ''}`, '', item.text.trim(), '')
    } else if (item.kind === 'reasoning') {
      lines.push('<details><summary>reasoning</summary>', '', item.text.trim(), '', '</details>', '')
    } else if (item.kind === 'tool-call') {
      lines.push(`- ⚙ \`${item.name}\` ${clip(item.args, 200)}`)
    } else if (item.kind === 'tool-result') {
      const text = String(item.text || '').trim()
      if (!text) continue
      lines.push(`  <details><summary>${item.name} result (${text.length} chars)</summary>`, '', '```text', text.slice(0, 4000), '```', '', '</details>')
    }
  }
  return lines.join('\n')
}
