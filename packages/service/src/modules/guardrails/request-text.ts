/**
 * The one reader of the text the request guardrails check (RLY-643). Every lane, whatever the protocol,
 * turns a request body into the same segments and each rule picks its scope among them.
 */
import type { GuardrailScope } from '@routerly/shared'

export type SegmentRole = 'user' | 'system' | 'tool' | 'assistant'

export interface TextSegment {
  role: SegmentRole
  text: string
  /** Written after the last model turn that a turn of the client follows. */
  fresh: boolean
  /** Part of the turn the model is still working on: a tool result does not close it (RLY-611). */
  open?: boolean
  /** Position of the message the text comes from: tells the last user message apart. */
  message?: number
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v)

type Part = { role: SegmentRole; text: string }
/**
 * One message or item of the conversation. `model` marks a turn of the model, with text or not; `toolResult` a
 * turn of the client that returns what a tool gave, even nothing.
 */
interface Turn { parts: Part[]; model: boolean; toolResult?: boolean }

const BINARY_PART = /image|audio|file|video|screenshot/

/** Text of a content value (string or typed blocks), each block with the role it speaks with. */
function contentParts(content: unknown, role: SegmentRole): Part[] {
  if (typeof content === 'string') return [{ role, text: content }]
  if (!Array.isArray(content)) return []
  const out: Part[] = []
  // Plain text blocks of one message read as one text, as `messageText` does.
  let text = ''
  const flush = (): void => {
    if (text) out.push({ role, text })
    text = ''
  }
  for (const block of content) {
    if (typeof block === 'string') { text += block; continue }
    if (!isObj(block)) continue
    const type = String(block['type'] ?? '')
    if (type.endsWith('tool_result')) {
      flush()
      out.push(...contentParts(block['content'], 'tool'))
    } else if (type === 'thinking' && typeof block['thinking'] === 'string') {
      flush()
      out.push({ role: 'assistant', text: block['thinking'] })
    } else if (type.endsWith('tool_use')) {
      flush()
      if (block['input'] !== undefined) out.push({ role: 'assistant', text: JSON.stringify(block['input']) })
    } else if (typeof block['text'] === 'string') {
      text += block['text']
    } else if (type === 'refusal' && typeof block['refusal'] === 'string') {
      text += block['refusal']
    } else if (type === 'document' || type === 'search_result') {
      flush()
      // A text document, or one made of blocks: the model reads it. Binary sources are not text.
      const source = isObj(block['source']) ? block['source'] : undefined
      if (source?.['type'] === 'text') out.push(...contentParts(source['data'], role))
      else if (source?.['type'] === 'content') out.push(...contentParts(source['content'], role))
      out.push(...contentParts(block['content'], role))
    }
  }
  flush()
  return out
}

/** What a tool returned: a string, text parts, or a structure the model reads as such. */
function outputParts(output: unknown): Part[] {
  const one = (v: unknown): string => {
    if (typeof v === 'string') return v
    if (!isObj(v)) return ''
    if (typeof v['text'] === 'string') return v['text']
    // An image or a file carries no text, only a payload.
    return BINARY_PART.test(String(v['type'] ?? '')) ? '' : JSON.stringify(v)
  }
  const text = Array.isArray(output) ? output.map(one).join('') : one(output)
  return text ? [{ role: 'tool', text }] : []
}

const ROLES: Record<string, SegmentRole> = {
  user: 'user', system: 'system', developer: 'system', assistant: 'assistant', model: 'assistant', tool: 'tool', function: 'tool',
}

/** A chat or Messages message, or a Responses item. */
function turnOf(raw: unknown): Turn | undefined {
  // `input` of embeddings and `prompt` of completions can be lists of plain texts.
  if (typeof raw === 'string') return { parts: [{ role: 'user', text: raw }], model: false }
  if (!isObj(raw)) return undefined
  const type = String(raw['type'] ?? '')
  if (raw['role'] !== undefined || type === 'message') {
    // An unknown role is read as the user's: unread text would be unchecked text.
    const role = ROLES[String(raw['role'])] ?? 'user'
    const parts = contentParts(raw['content'], role)
    const calls = Array.isArray(raw['tool_calls']) ? raw['tool_calls'] : raw['function_call'] ? [{ function: raw['function_call'] }] : []
    for (const call of calls) {
      const fn = isObj(call) && isObj(call['function']) ? call['function'] : undefined
      if (typeof fn?.['arguments'] === 'string') parts.push({ role: 'assistant', text: fn['arguments'] })
    }
    // The field some chat providers want back on the turns of the model.
    if (typeof raw['reasoning_content'] === 'string') parts.push({ role: 'assistant', text: raw['reasoning_content'] })
    const toolResult = role === 'tool'
      || (Array.isArray(raw['content']) && raw['content'].some((b) => isObj(b) && String(b['type']).endsWith('tool_result')))
    return { parts, model: role === 'assistant', toolResult }
  }
  // Responses items that are not messages.
  const args = raw['arguments'] ?? raw['input'] ?? raw['code']
  const hasOutput = raw['output'] !== undefined && raw['output'] !== null
  if (type.endsWith('_output')) return { parts: outputParts(raw['output']), model: false, toolResult: true }
  if (type.endsWith('_call') || type === 'reasoning') {
    const parts: Part[] = typeof args === 'string' ? [{ role: 'assistant', text: args }] : []
    // A reasoning item the client sends back carries what the model thought, as text.
    if (type === 'reasoning') parts.push(...contentParts(raw['summary'], 'assistant'), ...contentParts(raw['content'], 'assistant'))
    if (hasOutput) parts.push(...outputParts(raw['output']))
    return { parts, model: true }
  }
  if (hasOutput) return { parts: outputParts(raw['output']), model: false, toolResult: true }
  const parts = contentParts([raw], 'user')
  return parts.length ? { parts, model: false } : undefined
}

/**
 * The segments of a request body as the client wrote it: chat, Anthropic Messages, Responses, completions and
 * embeddings. Every field present is read, so no format has to be guessed. Token ids are not text.
 */
export function requestSegments(body: unknown): TextSegment[] {
  if (!isObj(body)) return []
  const turns: Turn[] = []
  // Instructions of the whole request: not part of a turn, the client may change them on every call.
  const head: Part[] = [...contentParts(body['system'], 'system'), ...contentParts(body['instructions'], 'system')]
  for (const field of ['messages', 'input', 'prompt'] as const) {
    const value = body[field]
    const list = typeof value === 'string' ? [value] : Array.isArray(value) ? value : []
    for (const raw of list) {
      const turn = turnOf(raw)
      if (turn) turns.push(turn)
    }
  }
  // A stored prompt template is filled with the client's own values.
  const variables = isObj(body['prompt']) && isObj(body['prompt']['variables']) ? body['prompt']['variables'] : {}
  for (const value of Object.values(variables)) {
    const turn = turnOf(isObj(value) ? { role: 'user', content: [value] } : value)
    if (turn) turns.push(turn)
  }
  if (typeof body['suffix'] === 'string') turns.push({ parts: [{ role: 'user', text: body['suffix'] }], model: false })

  // The boundary is the last model turn that a turn of the client follows. More model turns or a system
  // message do not make the question old: the model is still answering it. Model turns at the end are a
  // prefill the client wrote, new text like the rest.
  const answers = (t: Turn): boolean => !t.model && !(t.parts.length > 0 && t.parts.every((p) => p.role === 'system'))
  let boundary = turns.length - 1
  while (boundary >= 0 && !answers(turns[boundary]!)) boundary--
  while (boundary >= 0 && !turns[boundary]!.model) boundary--

  // The open turn starts after the last model turn the client replied to with no tool result at all: with one,
  // the model is still working on the same question, whatever text the client adds next to it (RLY-611).
  let openFrom = -1
  let answered = false
  let returned = false
  for (let i = turns.length - 1; i >= 0; i--) {
    const turn = turns[i]!
    if (!turn.model) {
      answered ||= answers(turn)
      returned ||= turn.toolResult === true
      continue
    }
    if (answered && !returned) { openFrom = i; break }
    answered = returned = false
  }

  const out: TextSegment[] = head.map((p) => ({ ...p, fresh: false }))
  turns.forEach((turn, message) => {
    for (const part of turn.parts) out.push({ ...part, fresh: message > boundary, open: message > openFrom, message })
  })
  return out.filter((s) => s.text.trim() !== '')
}

/** The user segments of the last user message that has text. */
function lastUserMessage(segments: readonly TextSegment[]): TextSegment[] {
  const last = [...segments].reverse().find((s) => s.role === 'user')
  return last ? segments.filter((s) => s.role === 'user' && s.message === last.message) : []
}

/** What a rule with this scope checks. Absent = `new`. */
export function selectScope(segments: readonly TextSegment[], scope: GuardrailScope = 'new'): TextSegment[] {
  if (scope === 'conversation') return [...segments]
  // What the user wrote in the turn still open, tool rounds included.
  const open = segments.filter((s) => s.role === 'user' && (s.fresh || s.open))
  if (scope === 'new') {
    // With no new text of the user or of a tool (an image, an empty result), the model is still answering the
    // last thing the user wrote: the default never reads less than `user` there.
    const last = segments.some((s) => s.fresh && (s.role === 'user' || s.role === 'tool')) ? [] : lastUserMessage(segments)
    // Every system text, wherever it is: the client can change it on every call.
    return segments.filter((s) => s.fresh || s.role === 'system' || open.includes(s) || last.includes(s))
  }
  // A turn with no user text (an image): the request is still the last one the user wrote.
  return open.length ? open : lastUserMessage(segments)
}

/** Whether the checked segments include the last thing the user wrote (RLY-608 remembers a verdict only then). */
export function includesLastUser(selected: readonly TextSegment[], segments: readonly TextSegment[]): boolean {
  const last = lastUserMessage(segments)
  return last.length > 0 && last.every((s) => selected.includes(s))
}

/** A model answer, for the response rules. */
export function responseSegments(text: string): TextSegment[] {
  return text.trim() === '' ? [] : [{ role: 'assistant', text, fresh: true }]
}
