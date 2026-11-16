import type { Message } from '@routerly/shared'
import type { PolicyRun } from './types.js'

const STUB = '[Old tool result content cleared]'
const DEFAULT_KEEP = 3

type Block = { type?: string; content?: unknown }

const size = (c: unknown): number => (typeof c === 'string' ? c.length : JSON.stringify(c ?? null).length)

/**
 * Replace the content of old tool results with a stub; the newest `keep` (default 3)
 * stay intact. Only the result payload changes: every tool_use/tool_result (OpenAI:
 * tool_calls/`tool` message) pair keeps its ids, so no pair is ever split. Recoverable:
 * the agent can run the tool again.
 */
export const clearToolResults: PolicyRun = ({ messages, keep }) => {
  const results: Array<{ msg: number; block?: number }> = []
  messages.forEach((m, msg) => {
    if (m.role === 'tool') results.push({ msg })
    else if (m.role === 'user' && Array.isArray(m.content)) {
      m.content.forEach((b, block) => {
        if ((b as Block | null)?.type === 'tool_result') results.push({ msg, block })
      })
    }
  })

  const out: Message[] = messages.slice()
  let changed = false
  for (const { msg, block } of results.slice(0, Math.max(0, results.length - (keep ?? DEFAULT_KEEP)))) {
    const m = out[msg]!
    if (block === undefined) {
      if (size(m.content) <= STUB.length) continue
      out[msg] = { ...m, content: STUB }
    } else {
      const blocks = (m.content as Block[]).slice()
      if (size(blocks[block]!.content) <= STUB.length) continue
      blocks[block] = { ...blocks[block]!, content: STUB }
      out[msg] = { ...m, content: blocks as Message['content'] }
    }
    changed = true
  }
  return changed ? out : messages
}
