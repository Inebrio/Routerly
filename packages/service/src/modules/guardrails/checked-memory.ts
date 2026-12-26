/**
 * What a request rule with `requestRounds: 'first'` has already judged and passed (RLY-608). Skipping a judge
 * needs proof that this server checked that very content: the shape of the history sent by a client proves
 * nothing, anyone can write an assistant turn and a tool result that never happened.
 *
 * A request is reduced to the start of its conversation (everything up to the last user message, the system
 * messages right after it, and the system prompt) as a digest. An entry says: this digest passed this rule for this router and caller.
 * Memory only, never persisted, logged or exposed; no message text is kept. A restart or another instance
 * knows nothing, so it judges. Twin of `optimizers/sentPrefixStore.ts`.
 */
import { createHash } from 'node:crypto'
import { canonicalJson } from '../api/revision.js'
import { foldTextContent } from '../../lib/message-identity.js'

export const CHECKED_TTL_MS = 60 * 60 * 1_000 // 1 hour from the check, not sliding
export const CHECKED_MAX_ENTRIES = 10_000

export type RequestShape = 'chat' | 'messages' | 'responses'

export interface RequestPrefix {
  /** Digest of the start of the turn, system prompt and messages included. */
  digest: string
  /** After that message there are only tool rounds: at least one result and nothing a user wrote. */
  continuation: boolean
  /** No `user` message follows it but bare tool results, so nothing written later is what the request rules read. */
  anchorIsLastUser: boolean
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)
const sha256 = (v: unknown): string => createHash('sha256').update(canonicalJson(v)).digest('hex')

/** Content without the `cache_control` of its blocks: clients move the marker from one round to the next. */
function unmarked(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  return content.map((block) => {
    if (!isObj(block)) return block
    const { cache_control: _marker, ...rest } = block
    return 'content' in rest ? { ...rest, content: unmarked(rest['content']) } : rest
  })
}

interface Item {
  value: Obj
  /** A user message with something the user (or the client on their behalf) wrote: it can anchor the turn. */
  anchor?: boolean
  /** Has the role `user`, whatever it carries. */
  user?: boolean
  /** A system or developer message of the list: right after the anchor, it is part of the start of the turn. */
  system?: boolean
  /** May follow the anchor inside a tool loop. */
  round?: boolean
  /** Carries a tool result. */
  result?: boolean
}

function chatItem(m: Obj): Item | undefined {
  switch (m['role']) {
    case 'user': return { value: m, anchor: true, user: true }
    case 'assistant': return { value: m, round: true }
    case 'tool': return { value: m, round: true, result: true }
    case 'system':
    case 'developer': return { value: m, system: true }
    default: return undefined
  }
}

function messagesItem(m: Obj): Item | undefined {
  // Claude Code puts one inside `messages`, after the user message.
  if (m['role'] === 'system') return { value: m, system: true }
  if (m['role'] === 'assistant') return { value: m, round: true }
  if (m['role'] !== 'user') return undefined
  const content = m['content']
  const blocks = Array.isArray(content) ? content : []
  const isResult = (b: unknown) => isObj(b) && b['type'] === 'tool_result'
  if (!blocks.some(isResult)) return { value: m, anchor: true, user: true }
  // A tool result with anything else beside it (a text, a reminder, an image) is judged.
  const only = blocks.every(isResult)
  return { value: m, user: true, round: only, result: only }
}

function responsesItem(m: Obj): Item | undefined {
  const type = m['type']
  if (type === 'message' || (type === undefined && m['role'] !== undefined)) {
    switch (m['role']) {
      case 'user': return { value: m, anchor: true, user: true }
      case 'assistant': return { value: m, round: true }
      case 'system':
      case 'developer': return { value: m, system: true }
      default: return undefined
    }
  }
  switch (type) {
    case 'function_call':
    case 'custom_tool_call':
    case 'reasoning': return { value: m, round: true }
    case 'function_call_output':
    case 'custom_tool_call_output': return { value: m, round: true, result: true }
    case 'additional_tools': return { value: m }
    default: return undefined
  }
}

const READERS = { chat: chatItem, messages: messagesItem, responses: responsesItem }

/**
 * The prefix of a client request, read on the body as received. `undefined` whenever something is not
 * understood, or part of the conversation is held by the provider: then nothing is skipped or remembered.
 */
export function requestPrefix(original: unknown, shape: RequestShape): RequestPrefix | undefined {
  if (!isObj(original)) return undefined
  if (shape === 'responses' && ['previous_response_id', 'conversation', 'prompt'].some((k) => original[k] != null)) return undefined
  const list = original[shape === 'responses' ? 'input' : 'messages']
  if (!Array.isArray(list)) return undefined
  const items: Item[] = []
  for (const raw of list) {
    const item = isObj(raw) ? READERS[shape](raw) : undefined
    if (!item) return undefined
    items.push(item)
  }
  let anchor = items.length - 1
  while (anchor >= 0 && !items[anchor]!.anchor) anchor--
  if (anchor === -1) return undefined
  // The start of the turn: the anchor and the system messages that directly follow it, all in the digest.
  let end = anchor + 1
  while (items[end]?.system) end++
  const after = items.slice(end)
  const prefix = {
    system: unmarked((shape === 'responses' ? original['instructions'] : original['system']) ?? null),
    messages: items.slice(0, end).map(({ value }) => ('content' in value ? { ...value, content: unmarked(value['content']) } : value)),
  }
  return {
    digest: sha256({ shape, prefix: foldTextContent(prefix) }),
    continuation: after.every((i) => i.round) && after.some((i) => i.result),
    anchorIsLastUser: !after.some((i) => i.user && !i.result),
  }
}

/** Key → expiry. Insertion order is age order. */
const checked = new Map<string, number>()

/** `scope` is everything a verdict depends on: content digest, rule, router, caller. */
export function checkedKey(scope: Record<string, unknown>): string {
  return sha256(scope)
}

export function wasChecked(key: string): boolean {
  const expiry = checked.get(key)
  if (expiry === undefined) return false
  if (expiry > Date.now()) return true
  checked.delete(key)
  return false
}

export function rememberChecked(key: string): void {
  checked.delete(key)
  if (checked.size >= CHECKED_MAX_ENTRIES) checked.delete(checked.keys().next().value!)
  checked.set(key, Date.now() + CHECKED_TTL_MS)
}

/** Test seam, and what a service restart does. */
export function resetCheckedMemory(): void {
  checked.clear()
}
