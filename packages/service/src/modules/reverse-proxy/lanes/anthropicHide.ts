import { Transform } from 'node:stream';

const isThinking = (t: unknown): boolean => t === 'thinking' || t === 'redacted_thinking';

/**
 * `reasoningOutput: 'hide'` on the verbatim Anthropic pass-through (ROUT-1341): removes the `thinking` and
 * `redacted_thinking` blocks from the answer, and renumbers the `index` of the later events so the client sees
 * contiguous blocks. Every other byte is forwarded as received.
 */
export function createAnthropicHideTransform(contentType: string | null): Transform {
  const sse = (contentType ?? '').toLowerCase().includes('text/event-stream');
  let pending = ''; // JSON: whole body; SSE: incomplete trailing event
  const dropped = new Set<number>(); // provider indexes of the thinking blocks being dropped
  const map = new Map<number, number>(); // provider index -> client index
  let next = 0;

  const sseEvent = (raw: string, out: string[]): void => {
    const lines = raw.split('\n');
    const di = lines.findIndex((l) => l.startsWith('data:'));
    if (di < 0) { out.push(raw); return; }
    let data: { type?: string; index?: number; content_block?: { type?: string } };
    try { data = JSON.parse(lines[di]!.slice(5)); } catch { out.push(raw); return; }
    const idx = data.index;
    if (typeof idx !== 'number' || !String(data.type).startsWith('content_block_')) { out.push(raw); return; }
    if (data.type === 'content_block_start') {
      if (isThinking(data.content_block?.type)) { dropped.add(idx); return; }
      map.set(idx, next++);
    } else if (dropped.has(idx)) {
      if (data.type === 'content_block_stop') dropped.delete(idx);
      return;
    }
    const to = map.get(idx);
    if (to === undefined || to === idx) { out.push(raw); return; }
    out.push([...lines.slice(0, di), `data: ${JSON.stringify({ ...data, index: to })}`, ...lines.slice(di + 1)].join('\n'));
  };

  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      pending += chunk.toString('utf8');
      if (!sse) return cb();
      const parts = pending.split('\n\n');
      pending = parts.pop() ?? '';
      const out: string[] = [];
      for (const p of parts) sseEvent(p, out);
      cb(null, out.length ? out.join('\n\n') + '\n\n' : undefined);
    },
    flush(cb) {
      if (sse) {
        const out: string[] = [];
        if (pending) sseEvent(pending, out);
        return cb(null, out.length ? out.join('\n\n') : undefined);
      }
      try {
        const body = JSON.parse(pending) as { content?: Array<{ type?: string }> };
        if (!Array.isArray(body.content) || !body.content.some((b) => isThinking(b?.type))) return cb(null, pending);
        body.content = body.content.filter((b) => !isThinking(b?.type));
        cb(null, JSON.stringify(body));
      } catch {
        cb(null, pending); // not JSON (e.g. upstream error page): forward as is
      }
    },
  });
}

/**
 * Hide is not applied when extended thinking meets tools: the next turn must send the thinking blocks (with
 * their signatures) back, and the client can only do that if it received them.
 */
export function hideAppliesToAnthropic(body: { thinking?: { type?: string }; tools?: unknown[]; messages?: unknown[] }): boolean {
  const t = body.thinking?.type;
  if (t !== 'enabled' && t !== 'adaptive') return true;
  if (Array.isArray(body.tools) && body.tools.length > 0) return false;
  const hasToolResult = (body.messages ?? []).some((m) => {
    const c = (m as { content?: unknown })?.content;
    return Array.isArray(c) && c.some((p) => (p as { type?: string })?.type === 'tool_result');
  });
  return !hasToolResult;
}
