/**
 * What the provider said about how an answer ended (ROUT-1102): its stop value and the number of tool
 * calls in it. Read from the answer the provider returned, never inferred from the text. A lane that does
 * not get the value from the provider leaves the field out (no default is written).
 */

export interface CallOutcomeFacts {
  stopReason?: string;
  toolCalls?: number;
}

type ChatLike = { choices?: { finish_reason?: unknown; message?: { tool_calls?: unknown } }[] };

/** Chat completion (SDK adapters, after their mapping to the chat view): the first choice's finish_reason and tool_calls. */
export function chatOutcome(response: unknown): CallOutcomeFacts {
  const choice = (response as ChatLike | undefined)?.choices?.[0];
  if (!choice) return {};
  const out: CallOutcomeFacts = {};
  if (typeof choice.finish_reason === 'string') out.stopReason = choice.finish_reason;
  if (choice.message) out.toolCalls = Array.isArray(choice.message.tool_calls) ? choice.message.tool_calls.length : 0;
  return out;
}

/** Anthropic Messages answer: `stop_reason` as sent, and the `tool_use` blocks in `content`. */
export function messagesOutcome(response: unknown): CallOutcomeFacts {
  const r = response as { stop_reason?: unknown; content?: unknown } | undefined;
  if (!r) return {};
  const out: CallOutcomeFacts = {};
  if (typeof r.stop_reason === 'string') out.stopReason = r.stop_reason;
  if (Array.isArray(r.content)) out.toolCalls = r.content.filter((b) => (b as { type?: unknown })?.type === 'tool_use').length;
  return out;
}

/**
 * Folds the chunks of one stream into the same facts: the last finish_reason seen, and the number of distinct
 * tool calls (by `index`, else by `id`). Nothing is set until a chunk arrives.
 */
export class StreamCallOutcome {
  private stop: string | undefined;
  private tools = new Set<string>();
  private seen = false;

  observe(chunk: unknown): void {
    const c = chunk as { choices?: { finish_reason?: unknown; delta?: { tool_calls?: unknown } }[] } | undefined;
    const choice = c?.choices?.[0];
    if (!choice) return;
    this.seen = true;
    if (typeof choice.finish_reason === 'string') this.stop = choice.finish_reason;
    const calls = choice.delta?.tool_calls;
    if (Array.isArray(calls)) {
      for (const tc of calls as { index?: unknown; id?: unknown }[]) {
        const key = tc.index !== undefined ? `i${String(tc.index)}` : tc.id !== undefined ? `d${String(tc.id)}` : undefined;
        if (key) this.tools.add(key);
      }
    }
  }

  facts(): CallOutcomeFacts {
    if (!this.seen) return {};
    return { ...(this.stop !== undefined ? { stopReason: this.stop } : {}), toolCalls: this.tools.size };
  }
}
