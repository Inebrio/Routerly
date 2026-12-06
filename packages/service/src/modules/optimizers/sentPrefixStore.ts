/**
 * In-memory store of the conversation prefix each router already sent to a provider (ROUT-1068).
 * A provider's prompt cache only holds while the start of the prompt is byte for byte the same, so
 * on the next turn the messages already sent go out again exactly as they were and the optimizers
 * work on the new ones alone.
 *
 * Keyed by router, token and the first messages of the conversation. Per entry: the hashes of the
 * client's original messages and, only where they differ from them, the messages actually sent.
 * Memory only, never persisted, never exposed. Entries expire after MAX_AGE_MS; a restart empties
 * the store. Twin of `routing/routingMemoryStore.ts`.
 */
import { createHash } from 'node:crypto'
import type { Message } from '@routerly/shared'
import { foldTextContent } from '../../lib/message-identity.js'

export const MAX_AGE_MS = 60 * 60 * 1_000 // 1 hour
export const MAX_ENTRIES = 1_000
/** Ceiling on the rewritten message text held across all entries, in serialized characters. */
export const MAX_TOTAL_CHARS = 32 * 1024 * 1024

interface Entry {
  /** Hash of every original message of the previous request, in order. */
  hashes: string[]
  /**
   * Aligned (same count and roles as the originals): one slot per original, `null` where the message
   * went out as received. Otherwise (a step merged or dropped messages): the whole list sent.
   */
  sent: Array<Message | null>
  aligned: boolean
  size: number
  ts: number
}

const store = new Map<string, Entry>()
let totalChars = 0

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

/** A copy without `cache_control` markers: clients move them to the newest blocks every turn. */
export function stripCacheControl<T>(v: T): T {
  if (Array.isArray(v)) return v.map((x) => stripCacheControl(x)) as T
  if (!isObj(v)) return v
  const out: Obj = {}
  for (const [k, val] of Object.entries(v)) if (k !== 'cache_control') out[k] = stripCacheControl(val)
  return out as T
}

const sha = (s: string): string => createHash('sha1').update(s).digest('hex')

export function hashMessage(m: Message): string {
  return sha(JSON.stringify(foldTextContent(stripCacheControl(m))))
}

/** Identifies a conversation by what never changes in it: its system prefix and first message. */
export function conversationKey(
  routerId: string,
  tokenId: string | undefined,
  system: unknown,
  messages: Message[],
  hashes: string[],
): string {
  let first = 0
  while (first < messages.length && messages[first]!.role === 'system') first++
  const head = sha(JSON.stringify([stripCacheControl(system ?? null), hashes.slice(0, first + 1)]))
  return `${routerId}:${tokenId ?? '-'}:${head}`
}

/** Markers present anywhere inside `v`, in document order. */
function markersIn(v: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(v)) for (const x of v) markersIn(x, out)
  else if (isObj(v)) {
    for (const [k, val] of Object.entries(v)) {
      if (k === 'cache_control') out.push(val)
      else markersIn(val, out)
    }
  }
  return out
}

const canCarryMarker = (b: Obj): boolean => b['type'] !== 'thinking' && b['type'] !== 'redacted_thinking'

/** Put `marker` on the last block of `m` that can carry one (thinking blocks cannot). */
function markLastBlock(m: Obj, marker: unknown): void {
  if (typeof m['content'] === 'string') {
    if (m['content']) m['content'] = [{ type: 'text', text: m['content'], cache_control: marker }]
    return
  }
  const blocks = m['content']
  if (!Array.isArray(blocks)) return
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]
    if (isObj(b) && canCarryMarker(b)) {
      b['cache_control'] = marker
      return
    }
  }
}

/** Copy the markers of `from` to the same places of `to`; returns the ones that found no place. */
function copyMarkers(from: unknown, to: unknown, lost: unknown[]): unknown[] {
  if (Array.isArray(from)) {
    if (Array.isArray(to) && to.length === from.length) from.forEach((x, i) => copyMarkers(x, to[i], lost))
    else markersIn(from, lost)
    return lost
  }
  if (!isObj(from)) return lost
  for (const [k, val] of Object.entries(from)) {
    if (k === 'cache_control') {
      if (isObj(to) && canCarryMarker(to)) to[k] = val
      else lost.push(val)
    } else copyMarkers(val, isObj(to) ? to[k] : undefined, lost)
  }
  return lost
}

/**
 * A message as it was sent before, carrying the cache markers of the CURRENT request. Replaying the
 * old markers would pile them up turn after turn, past the four breakpoints a provider accepts.
 */
function withCurrentMarkers(sent: Message, current: Message): Message {
  const out = structuredClone(sent) as unknown as Obj
  const lost = copyMarkers(current, out, [])
  if (lost.length > 0) markLastBlock(out, lost[lost.length - 1])
  return out as unknown as Message
}

export interface RecalledPrefix {
  /** What goes out in place of the first `consumed` original messages. */
  messages: Message[]
  consumed: number
}

const NOTHING: RecalledPrefix = { messages: [], consumed: 0 }

/**
 * The part of this request already sent on the previous turn. Aligned entries match message by
 * message up to the first difference; a rewritten list (merged or dropped messages) is reused only
 * when every original it stood for is still there. Anything else: nothing recognized.
 */
export function recallSentPrefix(key: string, originals: Message[], hashes: string[]): RecalledPrefix {
  const e = store.get(key)
  if (!e) return NOTHING
  if (e.ts < Date.now() - MAX_AGE_MS) {
    drop(key)
    return NOTHING
  }
  let same = 0
  while (same < e.hashes.length && same < hashes.length && e.hashes[same] === hashes[same]) same++
  if (e.aligned) {
    const messages = originals.slice(0, same).map((m, i) => {
      const s = e.sent[i]
      return s ? withCurrentMarkers(s, m) : m
    })
    return { messages, consumed: same }
  }
  if (same < e.hashes.length) return NOTHING
  const messages = structuredClone(e.sent) as Message[]
  const markers = markersIn(originals.slice(0, same))
  const last = messages[messages.length - 1]
  if (markers.length > 0 && last) markLastBlock(last as unknown as Obj, markers[markers.length - 1])
  return { messages, consumed: same }
}

function drop(key: string): void {
  const e = store.get(key)
  if (!e) return
  totalChars -= e.size
  store.delete(key)
}

/** Remember what went out for the original messages whose hashes are `hashes`. */
export function rememberSentPrefix(key: string, hashes: string[], sent: Message[], roles: string[]): void {
  drop(key)
  const aligned = sent.length === hashes.length && sent.every((m, i) => m.role === roles[i])
  let size = 0
  const slots = sent.map((m, i): Message | null => {
    if (aligned && hashMessage(m) === hashes[i]) return null
    const bare = stripCacheControl(m)
    size += JSON.stringify(bare).length
    return bare
  })
  if (size > MAX_TOTAL_CHARS) return
  const now = Date.now()
  // Insertion order is age order (a rewrite re-inserts), so expired and oldest entries come first.
  for (const [k, e] of store) {
    if (e.ts >= now - MAX_AGE_MS && store.size < MAX_ENTRIES && totalChars + size <= MAX_TOTAL_CHARS) break
    drop(k)
  }
  store.set(key, { hashes, sent: slots, aligned, size, ts: now })
  totalChars += size
}

/** Test seam, and what a service restart does. */
export function resetSentPrefixStore(): void {
  store.clear()
  totalChars = 0
}

/** Counts only, never content: entries, rewritten characters held, and client messages covered by all entries. */
export function sentPrefixStats(): { entries: number; chars: number; messages: number } {
  let messages = 0
  for (const e of store.values()) messages += e.hashes.length
  return { entries: store.size, chars: totalChars, messages }
}
