/**
 * Query matching for `find`.
 *
 * Three strategies, picked from the query shape:
 * - `regex`  — the caller passed a JavaScript regular expression.
 * - `cjk`    — one long CJK term with no spaces: ranked by character-bigram
 *              overlap, because word segmentation is unavailable.
 * - `words`  — every whitespace-separated term must appear.
 */

const CJK = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\uF900-\uFAFF]/

export function buildMatcher(query, regex) {
  const raw = String(query || '').trim()
  if (!raw) throw new Error('query is required')
  if (regex) {
    let compiled
    try {
      compiled = new RegExp(raw, 'gi')
    } catch (error) {
      throw new Error(`invalid regex "${raw}": ${error.message}`)
    }
    return {
      kind: 'regex',
      probes: [raw],
      total: 1,
      score(text) {
        if (!text) return { value: 0, full: false, matched: 0 }
        const found = text.match(compiled)
        const value = found ? found.length : 0
        return { value, full: value > 0, matched: value > 0 ? 1 : 0 }
      },
      describe: () => `/${raw}/`,
    }
  }
  const lowered = raw.toLowerCase()
  const words = lowered.split(/\s+/).filter(Boolean)
  const cjkOnly = words.length === 1 && CJK.test(words[0]) && words[0].length >= 3
  if (cjkOnly) {
    const phrase = words[0]
    const grams = new Set()
    for (let i = 0; i + 2 <= phrase.length; i += 1) grams.add(phrase.slice(i, i + 2))
    const list = [...grams]
    const need = Math.max(2, Math.ceil(list.length * 0.6))
    return {
      kind: 'cjk',
      probes: [phrase, ...list],
      total: list.length,
      score(text) {
        if (!text) return { value: 0, full: false, matched: 0 }
        const haystack = text.toLowerCase()
        let hits = 0
        for (const gram of list) if (haystack.includes(gram)) hits += 1
        const contains = haystack.includes(phrase)
        const full = contains || hits >= need
        return { value: contains ? hits + list.length : hits, full, matched: hits }
      },
      describe: () => `"${raw}" (CJK overlap)`,
    }
  }
  return {
    kind: 'words',
    probes: words,
    total: words.length,
    score(text) {
      if (!text) return { value: 0, full: false, matched: 0 }
      const haystack = text.toLowerCase()
      let hits = 0
      for (const word of words) if (haystack.includes(word)) hits += 1
      const full = hits === words.length
      return { value: full ? hits + 1 : hits, full, matched: hits }
    },
    describe: () => `"${raw}"`,
  }
}

/** A one-line window of `text` centred on the earliest probe hit. */
export function snippet(text, matcher, width = 140) {
  const flat = String(text).replace(/\s+/g, ' ').trim()
  if (flat.length <= width) return flat
  const lowered = flat.toLowerCase()
  let at = -1
  for (const probe of matcher.probes || []) {
    const index = lowered.indexOf(String(probe).toLowerCase())
    if (index >= 0 && (at < 0 || index < at)) at = index
  }
  if (at < 0) return `${flat.slice(0, width - 1)}…`
  const start = Math.max(0, at - Math.floor(width / 3))
  const end = Math.min(flat.length, start + width)
  return `${start > 0 ? '…' : ''}${flat.slice(start, end)}${end < flat.length ? '…' : ''}`
}
