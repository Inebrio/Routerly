import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { getCompatProfile, type CompatProfile } from '../descriptor.js';
import { restoreReasoning } from './reasoning-replay.js';
import { reasoningInto, withoutReasoning } from './reasoning-output.js';

/** Maps whose keys are user-chosen names, not schema keywords. */
const NAME_MAPS = new Set(['properties', 'patternProperties', '$defs', 'definitions', 'dependentSchemas']);

/**
 * Removes `keywords` from a JSON Schema. Keys of name maps (`properties`, `$defs`, …) are
 * never treated as keywords, so a tool argument called "pattern" survives.
 */
export function sanitizeSchema(node: unknown, keywords: readonly string[]): unknown {
  if (Array.isArray(node)) return node.map(n => sanitizeSchema(n, keywords));
  if (node === null || typeof node !== 'object') return node;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(node)) {
    if (keywords.includes(k) && (typeof v !== 'object' || v === null)) continue;
    if (NAME_MAPS.has(k) && v !== null && typeof v === 'object' && !Array.isArray(v)) {
      out[k] = Object.fromEntries(Object.entries(v).map(([name, s]) => [name, sanitizeSchema(s, keywords)]));
    } else {
      out[k] = sanitizeSchema(v, keywords);
    }
  }
  return out;
}

function sanitizeTools(tools: unknown, keywords: readonly string[]): unknown {
  if (!Array.isArray(tools)) return tools;
  return tools.map((t) => {
    const tool = t as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- untyped client payload
    const fn = tool?.function;
    if (fn?.parameters === undefined) return t;
    return { ...tool, function: { ...fn, parameters: sanitizeSchema(fn.parameters, keywords) } };
  });
}

/** Result of normalizing one request: the body to send, and whether the reasoning mode was turned off for it. */
export interface NormalizedRequest {
  request: ChatCompletionRequest;
  /** True when `reasoningPassback.disableWith` was applied: the client's reasoning mode was overridden. */
  thinkingDisabled: boolean;
  /** Earlier turns that carry their reasoning in the request sent, and who put it there (ROUT-1046). */
  passback?: { source: 'client' | 'gateway' | 'both'; turns: number };
  /** True when the client's reasoning was taken out because the model has no thinking (ROUT-1046). */
  removed?: boolean;
}

/**
 * Turns the reasoning mode off in `body` as the profile says (`disableWith`), and removes the client's
 * fields that the profile names as reasoning controls but does not set itself (`clientFields` minus
 * `disableWith`). Returns a new object; the input is not touched.
 */
export function disableThinking<T extends Record<string, unknown>>(body: T, pb: { clientFields: string[]; disableWith?: Record<string, unknown> }): T {
  const disableWith = pb.disableWith ?? {};
  const next: Record<string, unknown> = { ...body };
  for (const f of pb.clientFields) if (!(f in disableWith)) delete next[f];
  return { ...next, ...disableWith } as T;
}

/**
 * True when the provider refused the request because an assistant turn with tool calls carries no
 * reasoning (DeepSeek: "The reasoning_content in the thinking mode must be passed back to the API").
 * Matched on the HTTP 400 and the message, so any other 400 is not retried.
 */
export function isReasoningRejected(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown } | null;
  return e?.status === 400 && typeof e.message === 'string' && /reasoning_content[\s\S]*must be passed back/i.test(e.message);
}

/**
 * Applies a provider's compat profile to an OpenAI-shaped request. The input is not mutated and,
 * when the profile asks for nothing that applies, the same object comes back. The one outside input
 * is the reasoning store (reasoning-replay.ts), read to restore `reasoningPassback.field`.
 * Every transformation is data in the profile; default is a verbatim forward.
 */
export function normalizeRequest(request: ChatCompletionRequest, profile: CompatProfile | undefined, upstreamModel = ''): ChatCompletionRequest {
  return normalizeRequestDetailed(request, profile, upstreamModel).request;
}

export function normalizeRequestDetailed(request: ChatCompletionRequest, profile: CompatProfile | undefined, upstreamModel = '', thinking = false): NormalizedRequest {
  if (!profile) return { request, thinkingDisabled: false };
  const r = request as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any -- untyped client payload
  let out: Record<string, any> = r; // eslint-disable-line @typescript-eslint/no-explicit-any
  const set = (patch: Record<string, unknown>) => { out = { ...out, ...patch }; };
  let thinkingDisabled = false;

  const missingDefaults = Object.entries(profile.bodyDefaults ?? {}).filter(([k]) => r[k] === undefined);
  if (missingDefaults.length) set(Object.fromEntries(missingDefaults));

  if (profile.schemaDropKeywords?.length && Array.isArray(r.tools) && r.tools.length) {
    set({ tools: sanitizeTools(r.tools, profile.schemaDropKeywords) });
  }

  const pb = profile.reasoningPassback;
  let passback: NormalizedRequest['passback'];
  let removed = false;
  if (pb && pb.onlyWithThinking && !thinking) {
    const bare = withoutReasoning(out.messages);
    removed = bare !== out.messages;
    if (removed) set({ messages: bare });
  } else if (pb) {
    // The client's reasoning first, then (with or without tools) what the gateway remembered; only what is
    // still missing triggers the fallback below.
    const own = reasoningInto(out.messages, pb.field);
    const restored = restoreReasoning(own, pb.field, pb.toolTurnsOnly);
    if (restored !== out.messages) set({ messages: restored });
    const carried = (messages: unknown): number => Array.isArray(messages)
      ? messages.filter((m: any) => m?.role === 'assistant' && typeof m[pb.field] === 'string' && m[pb.field]).length // eslint-disable-line @typescript-eslint/no-explicit-any
      : 0;
    const turns = carried(restored);
    const fromClient = carried(own);
    if (turns) passback = { source: fromClient === 0 ? 'gateway' : fromClient === turns ? 'client' : 'both', turns };
  }
  // ROUT-1057: a tool-call turn without its reasoning is refused by the provider, whatever the client
  // asked for; the reasoning mode is then turned off for this call (the client's own choice included).
  if (pb?.disableWith && Array.isArray(r.tools) && r.tools.length
    && out.messages.some((m: any) => m.role === 'assistant' && Array.isArray(m.tool_calls) && m.tool_calls.length > 0 && typeof m[pb.field] !== 'string')) { // eslint-disable-line @typescript-eslint/no-explicit-any
    out = disableThinking(out, pb);
    thinkingDisabled = true;
  }

  if (profile.dropParams?.length && profile.dropParams.some(p => p in out)) {
    out = Object.fromEntries(Object.entries(out).filter(([k]) => !profile.dropParams!.includes(k)));
  }
  return { request: out as ChatCompletionRequest, thinkingDisabled, ...(passback ? { passback } : {}), ...(removed ? { removed } : {}) };
}

/** Name the provider knows: `upstreamModelId`, else the id without its `vendor/` prefix, else the id. */
export function upstreamModelName(model: ModelConfig): string {
  return model.upstreamModelId ?? (model.id.split('/').slice(1).join('/') || model.id);
}

/** Normalizes for the provider of `model`. Unknown provider → verbatim. */
export function normalizeForModel(request: ChatCompletionRequest, model: ModelConfig): ChatCompletionRequest {
  return normalizeForModelDetailed(request, model).request;
}

/** As `normalizeForModel`, also telling whether the reasoning mode was turned off (ROUT-1057). */
export function normalizeForModelDetailed(request: ChatCompletionRequest, model: ModelConfig): NormalizedRequest {
  return normalizeRequestDetailed(request, getCompatProfile(model.provider, model.endpoint), upstreamModelName(model), model.capabilities?.thinking === true);
}
