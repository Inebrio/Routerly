import { createHash } from 'node:crypto'
import type { Message } from '@routerly/shared'

// ponytail: in-memory only, single node. Ceiling: MAX_ENTRIES conversations for TTL_MS; a restart
// or an eviction costs one extra summary call. Persist (or share across nodes) only if that cost
// shows up in the compaction usage records. No conversation content is ever written to disk.
const MAX_ENTRIES = 1000
const TTL_MS = 6 * 60 * 60 * 1000

/** A summary of `messages[start, end)` of a conversation; `hash` pins the exact messages it covers. */
export interface SummaryEntry {
  start: number
  end: number
  hash: string
  summary: string
}

const store = new Map<string, { entry: SummaryEntry; at: number }>()

const sha256 = (s: string): string => createHash('sha256').update(s).digest('hex')

export const hashMessages = (messages: Message[]): string => sha256(JSON.stringify(messages))

/**
 * Cache key of a conversation: the caller's conversation id when it sent one
 * (`x-routerly-conversation-id`), otherwise router + token + the first non-system message,
 * which stays the same for as long as the conversation grows by appending. Either way the
 * summary model is part of the key: a summary written by one model is never served after
 * the router switches to another (ROUT-1069).
 */
export function summaryCacheKey(
  routerId: string,
  tokenId: string | undefined,
  conversationId: string | undefined,
  summaryModelId: string,
  messages: Message[],
): string {
  if (conversationId) return `${routerId}:c:${JSON.stringify([summaryModelId, conversationId])}`
  const first = messages.find((m) => m.role !== 'system')
  return sha256(`${routerId}\0${tokenId ?? ''}\0${summaryModelId}\0${JSON.stringify(first ?? null)}`)
}

/** Fresh entry for `key` (moved to the most-recent end), or undefined. */
export function getSummary(key: string): SummaryEntry | undefined {
  const hit = store.get(key)
  if (!hit) return undefined
  store.delete(key)
  if (Date.now() - hit.at > TTL_MS) return undefined
  store.set(key, hit)
  return hit.entry
}

export function putSummary(key: string, entry: SummaryEntry): void {
  store.delete(key)
  store.set(key, { entry, at: Date.now() })
  while (store.size > MAX_ENTRIES) store.delete(store.keys().next().value as string)
}

/** Test seam. */
export function clearSummaryCache(): void {
  store.clear()
}
