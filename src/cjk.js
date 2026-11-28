/**
 * CJK-aware text handling for the search index.
 *
 * SQLite FTS5 ships two tokenizers that matter here, and neither alone serves a
 * bilingual corpus:
 *
 *   unicode61  treats a run of Han characters as ONE token, so "虚拟机" never
 *              matches inside "查询虚拟机数量". English and two-letter tokens
 *              (VM, AI) work perfectly.
 *   trigram    splits into 3-character grams, so Chinese substring recall works
 *              but every two-character query (归档, 拆分, 插件, 拟机) and every
 *              2-letter query (VM, AI) returns nothing. It also costs 4.4x the
 *              raw text against unicode61's 2.0x.
 *
 * Measured on this machine over 637 sessions / 95.7 MB of text, trigram returned
 * zero hits for six of fifteen probe queries. So the index uses unicode61 and
 * pre-splits every Han run into overlapping bigrams:
 *
 *   "查询虚拟机数量" -> "查询 询虚 虚拟 拟机 机数 数量"
 *
 * unicode61 then sees each bigram as its own token. A query goes through the
 * same transform and its terms are ANDed, so "虚拟机" (-> "虚拟" AND "拟机")
 * matches the document while staying a substring test rather than a bag of
 * characters. Runs of one or two characters are left whole, which is what keeps
 * two-character queries working.
 *
 * Cost: 2.58x the raw text, against 2.01x for plain unicode61.
 */

/** Han, kana, and hangul runs: the scripts unicode61 will not split on its own. */
const CJK_RUN = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\uF900-\uFAFF]+/g

/**
 * Split every CJK run into overlapping bigrams, leaving all other text intact.
 * @param {string} text
 * @returns {string}
 */
export function cjkBigram(text) {
  return String(text ?? '').replace(CJK_RUN, (run) => {
    if (run.length <= 2) return run
    const parts = []
    for (let i = 0; i + 2 <= run.length; i += 1) parts.push(run.slice(i, i + 2))
    return ` ${parts.join(' ')} `
  })
}

/** Quote one term so FTS5 syntax (`-`, `OR`, `NEAR`, `*`, quotes) stays inert data. */
function quoteTerm(term) {
  return `"${term.replace(/"/g, '""')}"`
}

/**
 * Build the FTS5 MATCH expression for a caller query.
 *
 * Whitespace-separated terms are ANDed, each quoted, after the same bigram
 * transform the documents went through. An empty query is rejected by the
 * caller, never here.
 *
 * @param {string} query caller text
 * @returns {string} a MATCH expression
 */
export function buildMatch(query) {
  const prepared = cjkBigram(String(query ?? '').trim())
  const terms = prepared.split(/\s+/).filter(Boolean)
  if (terms.length === 0) throw new Error('query is required')
  return terms.map(quoteTerm).join(' AND ')
}

/**
 * Whether a query can be answered usefully by the bigram index.
 *
 * A single CJK character (or a single ASCII character) falls below the bigram
 * granularity and matches far too much to be worth an index hit; those queries
 * are left to the scanning path, which applies the overlap scoring.
 *
 * @param {string} query
 */
export function indexableQuery(query) {
  const text = String(query ?? '').trim()
  if (!text) return false
  const prepared = cjkBigram(text).replace(/\s+/g, '')
  return prepared.length >= 2
}
