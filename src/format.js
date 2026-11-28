/** One-line descriptions of a session, shared by list, find, read, and outline. */

import { clip, fmtSize, fmtTime } from './util.js'

export function sessionLabel(entry) {
  const title = entry.title ? `"${clip(entry.title, 60)}"` : '(untitled)'
  return `${entry.id} ${title}`
}

export function metaLine(entry) {
  const parts = []
  if (entry.cwd) parts.push(entry.cwd)
  parts.push(`created ${fmtTime(entry.createdAt)}`)
  parts.push(`active ${fmtTime(entry.updatedAt)}`)
  if (entry.eventCount) parts.push(`${entry.eventCount} events`)
  const size = fmtSize(entry.sizeBytes)
  if (size) parts.push(size)
  if (entry.delegationDepth > 0) parts.push(`subagent depth ${entry.delegationDepth}`)
  return parts.join(' · ')
}
