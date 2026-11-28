/** Operations exposed by the session_archive tool. */
export const ACTIONS = ['list', 'find', 'timeline', 'read', 'outline', 'export', 'workspaces']

export const DEFAULT_LIMIT = 20
export const DEFAULT_MAX_CHARS = 8000
export const DEFAULT_SCAN_LIMIT = 400
export const MAX_LIMIT = 100
export const MAX_MAX_CHARS = 60000
export const MAX_SCAN_LIMIT = 5000

/** How long a session listing stays valid before the store is re-read. */
export const LIST_TTL_MS = 8000
/** Parsed event logs kept in memory, bounded by count and by total bytes. */
export const EVENT_CACHE_SESSIONS = 6
export const EVENT_CACHE_BYTES = 24 * 1024 * 1024
/** Parallel log reads while scanning for a find query. */
export const SCAN_CONCURRENCY = 6
