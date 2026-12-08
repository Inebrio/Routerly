/**
 * Unica lettura del contenuto di una richiesta per policy di routing e stime token.
 *
 * Sulla lane Anthropic `ctx.request` è il body grezzo (`system` a parte, content
 * ad array con blocchi text/image/tool_use/tool_result); sulle lane chat è il
 * formato OpenAI. Tutte le policy leggono da qui, così la stessa richiesta
 * vale lo stesso su ogni lane.
 */

import type { AuxiliaryKind } from '@routerly/shared';

type Block = { type?: string; text?: unknown; thinking?: unknown; content?: unknown; input?: unknown };

/** Caratteri di un valore content: stringa, blocchi text e thinking, tool_use.input, tool_result. */
function contentChars(v: unknown): number {
  if (typeof v === 'string') return v.length;
  if (Array.isArray(v)) return v.reduce((s: number, p) => s + contentChars(p), 0);
  if (v && typeof v === 'object') {
    const b = v as Block;
    if (typeof b.text === 'string') return b.text.length;
    if (b.type === 'thinking' && typeof b.thinking === 'string') return b.thinking.length;
    if (b.type === 'tool_result') return contentChars(b.content);
    if (b.type === 'tool_use') return JSON.stringify(b.input ?? {}).length;
  }
  return 0;
}

/** Stima grossolana dei token in ingresso (1 token ≈ 4 caratteri): messaggi, system, tools. */
export function estimateInputTokens(
  request: { messages?: { content?: unknown }[]; system?: unknown; tools?: unknown },
): number {
  const messages = (request.messages ?? []).reduce((sum, m) => sum + contentChars(m.content), 0);
  const tools = Array.isArray(request.tools) && request.tools.length > 0 ? JSON.stringify(request.tools).length : 0;
  return Math.ceil((messages + contentChars(request.system) + tools) / 4);
}

/** Blocks the estimate cannot count: images, documents and files have no characters, redacted thinking no readable text. */
const UNCOUNTED_BLOCKS = new Set(['image', 'image_url', 'input_image', 'document', 'file', 'input_file', 'redacted_thinking']);

function hasUncounted(v: unknown): boolean {
  if (Array.isArray(v)) return v.some(hasUncounted);
  if (!v || typeof v !== 'object') return false;
  const b = v as Block;
  return (typeof b.type === 'string' && UNCOUNTED_BLOCKS.has(b.type)) || (b.type === 'tool_result' && hasUncounted(b.content));
}

/** True when `estimateInputTokens` left content out (ROUT-1297): the estimate is a lower bound, never a full count. */
export function estimateIsPartial(request: { messages?: { content?: unknown }[]; system?: unknown }): boolean {
  return (request.messages ?? []).some((m) => hasUncounted(m.content)) || hasUncounted(request.system);
}

/** Testo dei soli blocchi text (o della stringa) di un content. */
export function textOfContent(c: unknown): string {
  if (typeof c === 'string') return c;
  if (!Array.isArray(c)) return '';
  return c.flatMap(p => (p?.type === 'text' && typeof p.text === 'string' ? [p.text] : [])).join(' ');
}

/** Toglie i blocchi `<system-reminder>` che Claude Code antepone al testo dell'utente. */
export function stripSystemReminders(text: string): string {
  return text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
}

/** Testo dell'ultimo messaggio utente che ne ha; senza, concatenazione del testo di tutti i messaggi. */
export function lastUserText(request: { messages?: { role?: string; content?: unknown }[] }): string {
  const msgs = request.messages ?? [];
  const last = [...msgs].reverse()
    .map(m => (m.role === 'user' ? textOfContent(m.content) : ''))
    .find(t => t.trim());
  return last ?? msgs.map(m => textOfContent(m.content)).filter(Boolean).join(' ');
}

/** Testo del system prompt: messaggio `system` (chat) o campo `system` (Anthropic, stringa o blocchi). */
export function systemText(request: { messages?: { role?: string; content?: unknown }[]; system?: unknown }): string {
  const fromField = textOfContent(request.system);
  if (fromField) return fromField;
  const msg = (request.messages ?? []).find(m => m.role === 'system');
  return msg ? textOfContent(msg.content) : '';
}

/** Immagini nei messaggi (`image_url` chat, `image` Anthropic). */
export function imageCount(request: { messages?: { content?: unknown }[] }): number {
  return (request.messages ?? []).reduce((n, m) => n + (Array.isArray(m.content)
    ? (m.content as Block[]).filter(p => p?.type === 'image_url' || p?.type === 'image').length
    : 0), 0);
}

/** True se un messaggio porta un'immagine. */
export function hasImage(request: { messages?: { content?: unknown }[] }): boolean {
  return imageCount(request) > 0;
}

/** File e documenti nei messaggi (`file`/`input_file` chat e Responses, `document` Anthropic). */
export function attachmentCount(request: { messages?: { content?: unknown }[] }): number {
  return (request.messages ?? []).reduce((n, m) => n + (Array.isArray(m.content)
    ? (m.content as Block[]).filter(p => p?.type === 'file' || p?.type === 'input_file' || p?.type === 'document').length
    : 0), 0);
}

const DIGEST_MAX_CHARS = 3000;

type DigestRequest = {
  messages?: { role?: string; content?: unknown }[];
  system?: unknown;
  tools?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
};

/**
 * What a deciding model reads of an accessory request (ROUT-1110): its kind and size, never its text, which is
 * housekeeping and can be a whole transcript.
 */
export function auxiliaryDigest(request: DigestRequest, kind: AuxiliaryKind): string {
  const max = request.max_completion_tokens ?? request.max_tokens;
  return `Accessory request of a coding client (kind: ${kind}): about ${estimateInputTokens(request)} input tokens, ` +
    `max_tokens ${typeof max === 'number' ? max : 'not set'}. Its text is not shown.`;
}

/** La richiesta come la leggono i modelli che decidono (ranking e call configuration): conteggi e ultimo testo utente. */
export function requestDigest(request: DigestRequest, auxiliary?: AuxiliaryKind): string {
  if (auxiliary) return auxiliaryDigest(request, auxiliary);
  const text = stripSystemReminders(lastUserText(request)).slice(0, DIGEST_MAX_CHARS);
  const tools = Array.isArray(request.tools) ? request.tools.length : 0;
  return `Request (${request.messages?.length ?? 0} messages, ${tools} tools):\n${text}`;
}

/** True when the request carries tool definitions (OpenAI `tools` or the Anthropic body's `tools`). ROUT-1128. */
export function hasTools(request: object | undefined): boolean {
  const tools = (request as { tools?: unknown } | undefined)?.tools;
  return Array.isArray(tools) && tools.length > 0;
}

/**
 * Tool flags of a usage record, the one rule for every lane that writes one (ROUT-1128): a request with
 * tools is scored as its own class by health. `fault` is the classification of a failed attempt:
 * `requestRejected` marks the provider's own refusal of such a request (`invalid-request`), not a model outage.
 */
export function toolUsageFlags(request: unknown, fault?: { category: string }): { withTools?: true; requestRejected?: true } {
  if (typeof request !== 'object' || request === null || !hasTools(request)) return {};
  return fault?.category === 'invalid-request' ? { withTools: true, requestRejected: true } : { withTools: true };
}
