import type { ChatCompletionRequest, ModelConfig } from '@routerly/shared';
import { getCompatProfile, getProviderDescriptor } from '../descriptor.js';
import type { CallOptions, CompatEvent } from '../passthrough.js';
import { upstreamModelName } from './normalize.js';

type Body = Record<string, unknown>;

const hasTools = (r: unknown): boolean => Array.isArray((r as Body | undefined)?.tools) && ((r as Body).tools as unknown[]).length > 0;

/** The profile's tools-effort rule for this model, when the model has one (ROUT-1127): the effort cannot be chosen with tools. */
export function toolsEffortRule(model: ModelConfig): { value?: string } | undefined {
  const rules = getCompatProfile(model.provider, model.endpoint)?.toolsEffort;
  const name = upstreamModelName(model);
  return rules?.find((r) => new RegExp(r.modelPattern).test(name));
}

/** True when a call of this model with tools cannot take a requested effort: call configuration skips it (`tools_unsupported`). */
export const toolsEffortApplies = (model: ModelConfig, request: unknown): boolean => hasTools(request) && toolsEffortRule(model) !== undefined;

/** The effort the call would send: the router's wins over the client's (as the adapter writes it). */
function requestedEffort(request: Body, opts: CallOptions | undefined): string | undefined {
  const e = opts?.callSettings?.effort ?? request.reasoning_effort ?? (request.reasoning as { effort?: unknown } | undefined)?.effort;
  return typeof e === 'string' ? e : undefined;
}

/** The call with the effort set to `sent` (removed when absent), `reasoning` and `reasoning_summary` removed, and the router's effort dropped. */
function withEffort(request: ChatCompletionRequest, opts: CallOptions | undefined, sent: string | undefined, requested?: string): { request: ChatCompletionRequest; opts: CallOptions } {
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const { reasoning_effort, reasoning, reasoning_summary, ...rest } = request as Body;
  const { effort: _effort, ...callSettings } = opts?.callSettings ?? {};
  const adjusted = sent !== requested ? { effortAdjusted: { ...(requested !== undefined ? { requested } : {}), ...(sent !== undefined ? { sent } : {}) } } : {};
  return {
    request: (sent !== undefined ? { ...rest, reasoning_effort: sent } : rest) as ChatCompletionRequest,
    opts: { ...opts, ...(opts?.callSettings ? { callSettings } : {}), ...adjusted },
  };
}

/**
 * Applies the model's tools-effort rule (ROUT-1127) to one call: with tools, gpt-5.6+/gpt-6+ get `reasoning_effort: none`
 * and gpt-5.5 no effort, whatever the client or the router asked. Returns the same objects when nothing changes.
 */
export function applyToolsEffort(request: ChatCompletionRequest, model: ModelConfig, opts: CallOptions | undefined): { request: ChatCompletionRequest; opts: CallOptions | undefined; event?: CompatEvent } {
  const rule = hasTools(request) ? toolsEffortRule(model) : undefined;
  if (!rule) return { request, opts };
  const body = request as Body;
  const requested = requestedEffort(body, opts);
  const sent = rule.value ?? (requested === 'none' ? 'none' : undefined);
  if (sent === requested && body.reasoning === undefined && body.reasoning_summary === undefined) return { request, opts };
  const out = withEffort(request, opts, sent, requested);
  return sent === requested ? out : { ...out, event: { kind: 'effort-adjusted', reason: 'tools_unsupported', modelId: model.id, ...(requested !== undefined ? { requested } : {}), ...(sent !== undefined ? { sent } : {}) } };
}

/** True when the provider says function tools cannot be used with the reasoning effort that was sent. */
export function isToolsEffortRefused(err: unknown): boolean {
  const e = err as { status?: unknown; message?: unknown } | null;
  return e?.status === 400 && typeof e.message === 'string' && /Function tools with reasoning_effort/i.test(e.message);
}

/** Providers speaking the OpenAI protocol (openai, azure-openai, openrouter, custom, ...) can refuse an effort with tools. */
export const speaksOpenAI = (model: ModelConfig): boolean => model.provider === 'custom' || getProviderDescriptor(model.provider)?.protocol === 'openai';

/**
 * The one new attempt for a call refused with "Function tools with reasoning_effort": the same call with effort `none`.
 * Only when an effort other than `none` was sent with tools.
 */
export function toolsEffortRetry(request: ChatCompletionRequest, model: ModelConfig, opts: CallOptions | undefined): { request: ChatCompletionRequest; opts: CallOptions; event: CompatEvent } | undefined {
  if (!hasTools(request) || !speaksOpenAI(model)) return undefined;
  const sent = requestedEffort(request as Body, opts);
  if (sent === undefined || sent === 'none') return undefined;
  return { ...withEffort(request, opts, 'none', sent), event: { kind: 'effort-adjusted', reason: 'upstream_400_retry', modelId: model.id, requested: sent, sent: 'none' } };
}
