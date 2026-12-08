/**
 * The guardrail steering text merged into the outgoing system message, and taken off again
 * where the request is compared across turns (ROUT-1068, ROUT-1069).
 */
import type { Message } from '@routerly/shared'

/** Merge `injection` into the first system message of an OpenAI-shaped list, adding one when there is none. In place. */
export function mergeIntoSystemMessage(messages: Array<{ role?: string; content?: unknown }>, injection: string): void {
  const sys = messages.find((m) => m?.role === 'system')
  if (!sys) {
    messages.unshift({ role: 'system', content: injection })
    return
  }
  if (typeof sys.content === 'string' && sys.content.trim()) sys.content = `${sys.content}\n\n${injection}`
  else if (Array.isArray(sys.content)) sys.content.push({ type: 'text', text: injection })
  else sys.content = injection
}

/** A system content (OpenAI message content or Anthropic `system`) without the merged text. `undefined`: it held nothing else. */
export function withoutSystemInjection<T>(content: T, injection: string): T | string | undefined {
  if (typeof content === 'string') {
    if (content === injection) return undefined
    return content.endsWith(`\n\n${injection}`) ? content.slice(0, -(injection.length + 2)) : content
  }
  if (!Array.isArray(content)) return content
  const last = content[content.length - 1] as { type?: string; text?: string } | undefined
  return last?.type === 'text' && last.text === injection ? (content.slice(0, -1) as T) : content
}

/**
 * The messages as they were before `mergeIntoSystemMessage`. `hadSystem`: the client sent a system
 * message of its own; otherwise a system message holding only the injection was added and is removed.
 */
export function withoutInjection(messages: Message[], injection: string, hadSystem: boolean): Message[] {
  const at = messages.findIndex((m) => m.role === 'system')
  if (at < 0) return messages
  const content = messages[at]!.content
  const bare = withoutSystemInjection(content, injection)
  if (bare === content) return messages
  if (bare === undefined && !hadSystem) return messages.filter((_, i) => i !== at)
  return messages.map((m, i) => (i === at ? { ...m, content: (bare ?? '') as Message['content'] } : m))
}
