import type { ChatCompletionRequest, ModelConfig, StreamChunk } from '@routerly/shared';
import { AlterableRegistry } from '../../core/hooks/registry.js';
import type { ProviderAdapter } from './types.js';
import type { CallOptions } from './passthrough.js';
import { normalizeForModelDetailed, disableThinking, isReasoningRejected } from './compat/normalize.js';
import { getCompatProfile } from './descriptor.js';
import { applyToolsEffort, isToolsEffortRefused, toolsEffortRetry } from './compat/tools-effort.js';
import { captureResponse, captureStream } from './compat/reasoning-replay.js';
import { withoutReasoning } from './compat/reasoning-output.js';
import { OpenAIAdapter } from './openai.js';
import { AnthropicAdapter } from './anthropic.js';
import { AnthropicOAuthAdapter } from './anthropic-oauth.js';
import { OpenAIOAuthAdapter } from './openai-oauth.js';
import { GithubCopilotAdapter } from './github-copilot.js';
import { OpenAIWebAdapter } from './openai-web.js';
import { AnthropicWebAdapter } from './anthropic-web.js';
import { GeminiAdapter } from './gemini.js';
import { OllamaAdapter } from './ollama.js';
import { CustomAdapter } from './custom.js';
import { AzureOpenAIAdapter } from './azure-openai.js';
import { BedrockAdapter } from './bedrock.js';
import { VertexAdapter } from './vertex.js';

export type { ProviderAdapter };

/**
 * Hook-based provider dispatch. Built-in providers are registered below as
 * contributions; a future provider (built-in or third-party) is added with
 * a `.contribute()` call, no edit to this file's dispatch logic required.
 */
export const providerRegistry = new AlterableRegistry<ProviderAdapter>();

providerRegistry.contribute({ id: 'openai', value: new OpenAIAdapter() });
providerRegistry.contribute({ id: 'openai-oauth', value: new OpenAIOAuthAdapter() });
providerRegistry.contribute({ id: 'github-copilot', value: new GithubCopilotAdapter() });
// ponytail: unofficial web adapters, session key from browser cookies, may violate ToS
providerRegistry.contribute({ id: 'openai-web', value: new OpenAIWebAdapter() });
providerRegistry.contribute({ id: 'anthropic', value: new AnthropicAdapter() });
providerRegistry.contribute({ id: 'anthropic-oauth', value: new AnthropicOAuthAdapter() });
providerRegistry.contribute({ id: 'anthropic-web', value: new AnthropicWebAdapter() });
providerRegistry.contribute({ id: 'gemini', value: new GeminiAdapter() });
const ollamaAdapter = new OllamaAdapter();
providerRegistry.contribute({ id: 'ollama', value: ollamaAdapter });
providerRegistry.contribute({ id: 'ollama-cloud', value: ollamaAdapter });
providerRegistry.contribute({ id: 'custom', value: new CustomAdapter() });
// OpenAI-compatible hosted providers: default endpoints live in resolve.ts
const compatAdapter = new CustomAdapter();
for (const id of ['deepseek', 'groq', 'together', 'perplexity', 'xai', 'mistral', 'cohere', 'fireworks', 'cerebras', 'zerogpu', 'deepinfra', 'omniroute', 'minimax']) {
  providerRegistry.contribute({ id, value: compatAdapter });
}
providerRegistry.contribute({ id: 'azure-openai', value: new AzureOpenAIAdapter() });
providerRegistry.contribute({ id: 'bedrock', value: new BedrockAdapter() });
providerRegistry.contribute({ id: 'vertex', value: new VertexAdapter() });

const normalized = new WeakMap<ProviderAdapter, ProviderAdapter>();

/** What the compat seam decided for one call before the adapter runs (ROUT-1057). */
interface CompatPlan {
  request: ChatCompletionRequest;
  opts: CallOptions | undefined;
  /** Response reasoning field to remember, when the profile has one. */
  field?: string;
  /**
   * At most one retry, with the first of these that matches the refusal: the reasoning mode off (ROUT-1057), the
   * effort `none` with tools (ROUT-1127), or else the history without reasoning (ROUT-1046).
   */
  retries: Retry[];
}

interface Retry {
  request: ChatCompletionRequest;
  opts: CallOptions | undefined;
  matches: (err: unknown) => boolean;
  /** Reports the decision: before the retry, or once it worked with `onSuccess`. */
  notify: () => void;
  /** The retry is only a guess: it is reported when it works, and its own failure gives way to the first error. */
  onSuccess?: true;
}

/**
 * A provider that does not take the reasoning a client left in the history (ROUT-1046). No provider list and no
 * reading of the error text: a 400 or 422 on a history that carries reasoning is tried once without it.
 */
function reasoningRetry(request: ChatCompletionRequest, opts: CallOptions | undefined, notify: () => void): Retry | undefined {
  const messages = withoutReasoning(request.messages);
  if (messages === request.messages) return undefined;
  const matches = (err: unknown) => [400, 422].includes((err as { status?: number } | null)?.status ?? 0);
  return { request: { ...request, messages }, opts, matches, notify, onSuccess: true };
}

function planCall(r: ChatCompletionRequest, m: ModelConfig, o: CallOptions | undefined): CompatPlan {
  const profile = getCompatProfile(m.provider, m.endpoint);
  const pb = profile?.reasoningPassback;
  const normalized = normalizeForModelDetailed(r, m);
  const { thinkingDisabled, passback, removed } = normalized;
  const notify = (reason: 'missing_reasoning' | 'upstream_400_retry') => o?.onCompat?.({ kind: 'thinking-disabled', reason, modelId: m.id });
  const notifyRemoved = (reason: 'model_not_thinking' | 'upstream_refused') => o?.onCompat?.({ kind: 'reasoning-removed', modelId: m.id, reason });
  if (thinkingDisabled) notify('missing_reasoning');
  if (passback) o?.onCompat?.({ kind: 'reasoning-passback', modelId: m.id, ...passback });
  if (removed) notifyRemoved('model_not_thinking');
  const off: CallOptions = { ...o, thinkingDisabled: true };
  const adjusted = applyToolsEffort(normalized.request, m, thinkingDisabled ? off : o);
  if (adjusted.event) o?.onCompat?.(adjusted.event);
  const { request, opts } = adjusted;
  const toolsRetry = toolsEffortRetry(request, m, opts);
  const profileRetry: Retry | undefined = pb?.disableWith && !thinkingDisabled
    ? { request: disableThinking(request, pb), opts: off, matches: isReasoningRejected, notify: () => notify('upstream_400_retry') }
    : toolsRetry
      ? { request: toolsRetry.request, opts: toolsRetry.opts, matches: isToolsEffortRefused, notify: () => o?.onCompat?.(toolsRetry.event) }
      : undefined;
  const lastResort = reasoningRetry(request, opts, () => notifyRemoved('upstream_refused'));
  return {
    request,
    opts,
    ...(pb ? { field: pb.field } : {}),
    retries: [profileRetry, lastResort].filter((x): x is Retry => x !== undefined),
  };
}

/** Streams the adapter's chunks; a refusal before the first chunk is retried once with the retry that matches it. */
async function* retryBeforeFirstChunk(
  first: AsyncIterable<StreamChunk>,
  retries: Retry[],
  call: (retry: Retry) => AsyncIterable<StreamChunk>,
): AsyncGenerator<StreamChunk> {
  let started = false;
  try {
    for await (const chunk of first) {
      started = true;
      yield chunk;
    }
  } catch (err) {
    const retry = started ? undefined : retries.find((x) => x.matches(err));
    if (!retry) throw err;
    if (!retry.onSuccess) {
      retry.notify();
      yield* call(retry);
      return;
    }
    let answered = false;
    try {
      for await (const chunk of call(retry)) {
        if (!answered) { answered = true; retry.notify(); }
        yield chunk;
      }
    } catch (again) {
      throw answered ? again : err;
    }
    if (!answered) retry.notify();
  }
}

/**
 * Wraps an adapter so every request goes through the provider's compat profile
 * (ROUT-713) before the adapter sees it: one seam for all lanes, the connection test
 * and the conformance runner. ROUT-1057: a refused reasoning turn is retried once with
 * the reasoning mode off, and every such decision is reported through `CallOptions.onCompat`.
 */
function withCompat(adapter: ProviderAdapter): ProviderAdapter {
  let wrapped = normalized.get(adapter);
  if (!wrapped) {
    wrapped = Object.create(adapter, {
      chatCompletion: { value: async (r: Parameters<ProviderAdapter['chatCompletion']>[0], m: ModelConfig, o?: Parameters<ProviderAdapter['chatCompletion']>[2]) => {
        const plan = planCall(r, m, o);
        let res: Awaited<ReturnType<ProviderAdapter['chatCompletion']>>;
        try {
          res = await adapter.chatCompletion(plan.request, m, plan.opts);
        } catch (err) {
          const retry = plan.retries.find((x) => x.matches(err));
          if (!retry) throw err;
          if (!retry.onSuccess) retry.notify();
          try {
            res = await adapter.chatCompletion(retry.request, m, retry.opts);
          } catch (again) {
            throw retry.onSuccess ? err : again;
          }
          if (retry.onSuccess) retry.notify();
        }
        if (plan.field) captureResponse(res, plan.field);
        return res;
      } },
      streamCompletion: { value: (r: Parameters<ProviderAdapter['streamCompletion']>[0], m: ModelConfig, o?: Parameters<ProviderAdapter['streamCompletion']>[2]) => {
        const plan = planCall(r, m, o);
        const first = adapter.streamCompletion(plan.request, m, plan.opts);
        const stream = retryBeforeFirstChunk(first, plan.retries, (x) => adapter.streamCompletion(x.request, m, x.opts));
        return plan.field ? captureStream(stream, plan.field) : stream;
      } },
    }) as ProviderAdapter;
    normalized.set(adapter, wrapped);
  }
  return wrapped;
}

/**
 * Returns the appropriate adapter for a given model config.
 * Throws if the provider is not recognized.
 */
export function getProviderAdapter(model: ModelConfig): ProviderAdapter {
  const adapter = providerRegistry.get(model.provider);
  if (!adapter) {
    throw new Error(`Unknown provider "${model.provider}" for model "${model.id}"`);
  }
  return withCompat(adapter);
}
