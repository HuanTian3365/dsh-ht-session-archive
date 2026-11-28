/**
 * Turn a stored session event log into the flat entry list and turn table that
 * every read/outline/export renderer consumes.
 *
 * Entries are ordered as stored. `injected` marks user turns the harness
 * inserted itself (workspace instructions, time context, compaction
 * checkpoints) rather than text the human typed.
 */

export function extractSession(events) {
  const entries = []
  const turns = new Map()
  const callNames = new Map()
  const orphanUser = []
  let header
  let title = ''
  let activeTurn

  const touchTurn = (turn) => {
    if (!turns.has(turn)) turns.set(turn, { turn, start: 0, end: 0, steps: 0, tools: new Map(), userText: '', assistantText: '' })
    return turns.get(turn)
  }

  for (const event of events) {
    if (!event || typeof event !== 'object') continue
    const type = event.type
    if (type === 'session') { header = event; continue }
    if (type === 'session/title') {
      const value = event.data?.title
      if (typeof value === 'string' && value.trim()) title = value.trim()
      continue
    }
    if (type === 'user/message') {
      const message = event.data || {}
      const text = blocksToText(message.content)
      const source = message.source?.kind || 'user'
      if (!text.trim()) continue
      entries.push({ seq: event.seq, time: event.time, role: 'user', kind: 'text', text, source, injected: source !== 'user', turn: activeTurn ?? currentTurn(entries) })
      continue
    }
    if (type === 'agent/inbox/spliced') {
      for (const item of event.data?.inserted || []) {
        if (item?.role !== 'user') continue
        const text = blocksToText(item.content)
        const source = item.source?.kind || 'user'
        if (text.trim()) orphanUser.push({ seq: event.seq, time: event.time, role: 'user', kind: 'text', text, source, injected: source !== 'user' })
      }
      continue
    }
    if (type === 'assistant/message') {
      const message = event.data?.message || {}
      const turn = event.data?.turn
      const step = event.data?.step
      if (turn !== undefined) touchTurn(turn).steps = Math.max(touchTurn(turn).steps, step || 0)
      let textParts = []
      for (const block of message.content || []) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text') {
          if (typeof block.text === 'string' && block.text.trim()) textParts.push(block.text)
          entries.push({ seq: event.seq, time: event.time, role: 'assistant', kind: 'text', text: block.text || '', turn, step })
        } else if (block.type === 'reasoning') {
          entries.push({ seq: event.seq, time: event.time, role: 'assistant', kind: 'reasoning', text: block.text || '', turn, step })
        } else if (block.type === 'tool-call') {
          callNames.set(block.id, block.name)
          entries.push({
            seq: event.seq,
            time: event.time,
            role: 'assistant',
            kind: 'tool-call',
            text: '',
            name: block.name,
            args: block.arguments,
            callId: block.id,
            turn,
            step,
          })
          if (turn !== undefined) {
            const bucket = touchTurn(turn).tools
            bucket.set(block.name, (bucket.get(block.name) || 0) + 1)
          }
        }
      }
      if (turn !== undefined && textParts.length > 0) {
        const bucket = touchTurn(turn)
        if (!bucket.assistantText) bucket.assistantText = textParts.join(' ')
      }
      continue
    }
    if (type === 'tool/result') {
      const message = event.data?.message || {}
      const callId = message.toolCallId || event.data?.toolCallId
      const text = blocksToText(message.content)
      entries.push({
        seq: event.seq,
        time: event.time,
        role: 'tool',
        kind: 'tool-result',
        text,
        name: callNames.get(callId) || 'tool',
        callId,
        turn: event.data?.turn,
        step: event.data?.step,
      })
      continue
    }
    if (type === 'turn/start') {
      const turn = event.data?.turn
      if (turn !== undefined) { activeTurn = turn; const bucket = touchTurn(turn); bucket.start = event.time }
      continue
    }
    if (type === 'turn/end') {
      const turn = event.data?.turn
      if (turn !== undefined) { const bucket = touchTurn(turn); bucket.end = event.time }
      continue
    }
  }

  // `agent/inbox/spliced` records the same user text that a `user/message` event
  // already wrote — 96 of 98 in one large session — plus the occasional message
  // with no other record at all. Merging them unconditionally duplicated almost
  // every user turn, so deduplicate by text: the copies stay out, the orphans
  // still get in.
  if (orphanUser.length > 0) {
    const seen = new Set()
    for (const item of entries) {
      if (item.role === 'user') seen.add(item.text.trim())
    }
    const extra = []
    for (const item of orphanUser) {
      const text = item.text.trim()
      if (seen.has(text)) continue
      seen.add(text)
      extra.push(item)
    }
    if (extra.length > 0) {
      entries.push(...extra)
      entries.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
    }
  }

  // A message recorded before the first `turn/start`, or spliced in with no turn
  // context, carries no turn number — and an entry without one escaped every
  // `fromTurn`/`toTurn` filter, so `read { fromTurn: 60 }` still printed it.
  // Attach the nearest following turn, which is the turn that message opened.
  let nextTurn
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const item = entries[index]
    if (item.turn !== undefined) { nextTurn = item.turn; continue }
    if (item.role === 'user' && item.kind === 'text') item.turn = nextTurn
  }

  // Attach the first real user text of each turn for outlines.
  for (const entry of entries) {
    if (entry.role === 'user' && !entry.injected && entry.turn !== undefined) {
      const bucket = turns.get(entry.turn)
      if (bucket && !bucket.userText) bucket.userText = entry.text
    }
  }

  return { header, title, entries, turns: [...turns.values()].sort((a, b) => a.turn - b.turn) }
}

function currentTurn(entries) {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    if (entries[i].turn !== undefined) return entries[i].turn
  }
  return undefined
}

export function blocksToText(content) {
  if (!Array.isArray(content)) {
    if (typeof content === 'string') return content
    return ''
  }
  const parts = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    else if (block.type === 'image' || block.type === 'image-url') parts.push('[image]')
    else if (block.type === 'reasoning' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('\n')
}
