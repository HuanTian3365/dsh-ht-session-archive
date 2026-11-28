/**
 * Parse a time bound accepted by `since` / `until`: a relative span (90m, 12h,
 * 7d, 3w, 1y), `today`, or a bare date / timestamp `Date.parse` understands.
 *
 * A bare `YYYY-MM-DD` means that day in the *caller's* time zone. `Date.parse`
 * would read it as UTC midnight, which in UTC+8 silently drops the first eight
 * hours of the day — exactly the hours someone browsing "what did I do on the
 * 27th" is asking about. With `endOfDay` it covers the whole day, which is what
 * an upper bound on a bare date means.
 *
 * @param {unknown} value
 * @param {number} now
 * @param {string} label used in the error message
 * @param {{ endOfDay?: boolean }} [options]
 * @returns {number | undefined}
 */
export function parseWhen(value, now, label, options = {}) {
  if (value === undefined || value === null || value === '') return undefined
  const text = String(value).trim()
  const relative = /^(\d+(?:\.\d+)?)\s*(m|min|mins|h|hr|hrs|d|day|days|w|wk|wks|y|yr|yrs)$/i.exec(text)
  if (relative) {
    const amount = Number(relative[1])
    const unit = relative[2].toLowerCase()
    const scale = unit.startsWith('m') ? 60000
      : unit.startsWith('h') ? 3600000
        : unit.startsWith('d') ? 86400000
          : unit.startsWith('w') ? 604800000
            : 31536000000
    return now - amount * scale
  }
  // A bare number is neither a span (no unit) nor a date. `Date.parse('4')`
  // answers 2001-04-01, which would silently filter to an empty window.
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    throw new Error(`cannot parse ${label} "${value}"; add a unit (7d, 12h, 90m, 1y) or use a date such as 2026-11-01`)
  }
  if (/^today$/i.test(text)) {
    const date = new Date(now)
    date.setHours(0, 0, 0, 0)
    return date.getTime()
  }
  const bareDate = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text)
  if (bareDate) {
    const date = new Date(Number(bareDate[1]), Number(bareDate[2]) - 1, Number(bareDate[3]))
    if (Number.isNaN(date.getTime())) {
      throw new Error(`cannot parse ${label} "${value}"; that date does not exist`)
    }
    if (options.endOfDay) date.setHours(23, 59, 59, 999)
    return date.getTime()
  }
  const parsed = Date.parse(text)
  if (Number.isFinite(parsed)) return parsed
  throw new Error(`cannot parse ${label} "${value}"; use an ISO date (2026-11-01) or a span such as 7d, 12h, 90m, 1y`)
}
