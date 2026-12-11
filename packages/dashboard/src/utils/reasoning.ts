/** Reasoning of a streamed or complete chat message: the field of any endpoint (`reasoning_content`, `reasoning`, `thinking`). */
export function reasoningField(part: unknown): string {
  const p = (part ?? {}) as Record<string, unknown>;
  for (const k of ['reasoning_content', 'reasoning', 'thinking']) if (typeof p[k] === 'string' && p[k] !== '') return p[k] as string;
  return '';
}

/**
 * A leading `<think>…</think>` of the content, shown apart from the answer (view only: nothing sent to the client changes).
 * An unclosed tag, as during a stream, is all reasoning so far.
 */
export function splitThink(content: string): { thinking: string; content: string } {
  const m = /^\s*<think>/.exec(content);
  if (!m) return { thinking: '', content };
  const rest = content.slice(m[0].length);
  const end = rest.indexOf('</think>');
  return end < 0 ? { thinking: rest.trim(), content: '' } : { thinking: rest.slice(0, end).trim(), content: rest.slice(end + 8).replace(/^\s+/, '') };
}
