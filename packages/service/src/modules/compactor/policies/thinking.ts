import type { Message } from '@routerly/shared'

const THINKING = new Set(['thinking', 'redacted_thinking'])

/**
 * Remove every `thinking` / `redacted_thinking` block from the assistant messages.
 * Anthropic checks the prefix of the request against the thinking blocks it returned:
 * trimming the history around a kept block fails, while removing all of them is valid
 * and a gap is not (https://platform.claude.com/docs/en/build-with-claude/preserved-thinking).
 * An assistant message that only held thinking is dropped: consecutive same-role turns
 * are combined by the API (https://platform.claude.com/docs/en/api/messages), so the
 * result stays valid without inventing text.
 */
export function stripThinking(messages: Message[]): { messages: Message[]; removed: number } {
  let removed = 0
  const out: Message[] = []
  for (const m of messages) {
    if (m.role !== 'assistant' || !Array.isArray(m.content)) {
      out.push(m)
      continue
    }
    const kept = m.content.filter((b) => !THINKING.has((b as { type?: string } | null)?.type ?? ''))
    if (kept.length === m.content.length) {
      out.push(m)
      continue
    }
    removed += m.content.length - kept.length
    if (kept.length > 0) out.push({ ...m, content: kept })
  }
  return removed > 0 ? { messages: out, removed } : { messages, removed }
}
