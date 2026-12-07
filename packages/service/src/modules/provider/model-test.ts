import { isDecisionModel, isUsableKind, modelKind, type EffectiveModel, type ModelTestCode, type ModelTestResult } from '@routerly/shared';
import { getProviderAdapter } from './registry.js';
import { oauthRejectedMessage } from '../../lib/protocol-errors.js';
import { getEmbeddingProvider, embeddingTypeFor } from '../embeddings/dispatch.js';
import { decide } from '../decision/dispatch.js';
import { UNTRACKED } from '../reverse-proxy/attribution.js';

// The one model test: the kind picks the probe, the upstream failure is classified into a code the surfaces translate (ROUT-862).

/** Output budget of the chat ping. 5 was too low for models that reason before answering (gpt-5.1 answered 400). */
export const PING_MAX_TOKENS = 32;

/** Classifies an upstream failure by status and text. The raw text stays as secondary detail. */
export function classifyTestError(err: unknown): ModelTestCode {
  const e = err as { status?: number; code?: string; message?: string; cause?: { code?: string } };
  const text = `${e?.message ?? err}`;
  const status = e?.status ?? Number(/^(\d{3})\b/.exec(text)?.[1]);
  if (status === 401 || status === 403) return 'auth_failed';
  if (status === 429) return 'rate_limited';
  if (/not a chat model|only supported in v1\/responses|v1\/responses/i.test(text)) return 'not_chat_model';
  if (status === 404 && /does not exist|deprecated|model_not_found|not found|not_found_error/i.test(`${text} ${e?.code ?? ''}`)) return 'model_not_offered';
  if (status === 400 && /audio/i.test(text) && /modalit|requires/i.test(text)) return 'requires_audio';
  if (status === 400 && (e?.code === 'unsupported_parameter' || /unsupported (parameter|value)|is not supported with this model/i.test(text))) return 'unsupported_parameter';
  if (!status && /fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|timed? ?out|aborted|socket|connection error/i.test(`${text} ${e?.cause?.code ?? ''}`)) return 'unreachable';
  return 'upstream_error';
}

/**
 * True only when a 404 proves THIS model is missing: the body says `model_not_found`, or says the model does not
 * exist / was not found and names the tested id. A bare "Not Found" (wrong base URL, bad proxy) proves nothing.
 */
export function modelMissing(err: unknown, upstreamId: string): boolean {
  const e = err as { status?: number; code?: string; type?: string; message?: string };
  const text = `${e?.message ?? err}`;
  if ((e?.status ?? Number(/^(\d{3})\b/.exec(text)?.[1])) !== 404) return false;
  if (e?.code === 'model_not_found' || e?.type === 'model_not_found' || /model_not_found/.test(text)) return true;
  const named = new RegExp(`(^|[^\\w.-])${upstreamId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}($|[^\\w.-])`, 'i');
  return /model\b[^]*\b(does not exist|not found)/i.test(text) && named.test(text);
}

/** OpenAI answers 400 when a reasoning model (o3, gpt-5) spends the ping budget thinking: the model exists and serves, so the test passes. */
export function isOutputLimitError(err: unknown): boolean {
  return /max_tokens or model output limit was reached/i.test(`${(err as { message?: string })?.message ?? err}`);
}

export async function testModelConfig(model: EffectiveModel, log?: { warn: (o: object, m: string) => void }): Promise<ModelTestResult> {
  const t0 = Date.now();
  const upstream = model.upstreamModelId ?? model.id;
  const kind = modelKind({ id: upstream, capabilities: model.capabilities });
  if (!isUsableKind(kind)) return { ok: false, latencyMs: 0, code: 'not_testable', kind };
  try {
    if (model.provider === 'openai-oauth') {
      // Same call as the chat lane (Codex backend, same credential), so Test and traffic agree.
      const { streamOpenAIOAuthChunks, chunksToChatResponse } = await import('../reverse-proxy/lanes/openaiOAuthForward.js');
      const chunks = streamOpenAIOAuthChunks(
        { model: upstream, messages: [{ role: 'user', content: 'ping' }], max_tokens: PING_MAX_TOKENS },
        model, log as never, { traceId: `test-${Date.now()}`, attribution: UNTRACKED });
      await chunksToChatResponse(chunks, model.id);
    } else if (kind === 'embedding') {
      // An embedding model has no chat endpoint: probe /embeddings, as the routing policies do.
      await getEmbeddingProvider(embeddingTypeFor(model.provider), model.endpoint, model.apiKey).embed(['ping'], upstream);
    } else if (isDecisionModel(model)) {
      await decide(model, 'Hello', { probe: { type: 'noul', instructions: 'Is this text a greeting?' } });
    } else {
      // A 200 that stopped on the length limit is still a working model (the 400 variant is handled in the catch).
      await getProviderAdapter(model).chatCompletion({ model: upstream, messages: [{ role: 'user', content: 'ping' }], max_tokens: PING_MAX_TOKENS }, model);
    }
    return { ok: true, latencyMs: Date.now() - t0, kind };
  } catch (err) {
    if (isOutputLimitError(err)) return { ok: true, latencyMs: Date.now() - t0, kind };
    const code = classifyTestError(err);
    const raw = err instanceof Error ? err.message : String(err);
    // A refused OAuth token names its connection (ROUT-935), as on the request lanes.
    const status = (err as { status?: number })?.status ?? Number(/^(\d{3})\b/.exec(raw)?.[1]);
    const named = code === 'auth_failed' && status === 401 && model.connectionLabel ? oauthRejectedMessage(model.connectionLabel, model.provider) : undefined;
    // An unreachable endpoint names itself (ROUT-547): "fetch failed" alone does not say which URL was dialled.
    const detail = named ?? (code === 'unreachable' && model.endpoint && !raw.includes(model.endpoint) ? `${raw} (${model.endpoint})` : raw);
    // Ollama Cloud answers 401 for a missing or wrong key: say where to create one (never the key itself).
    const cloudKey = model.provider === 'ollama-cloud' && code === 'auth_failed';
    const finalDetail = cloudKey ? `${detail} (Ollama Cloud rejected the API key: create one at https://ollama.com/settings/keys)` : detail;
    log?.warn({ modelId: model.id, err: detail }, 'model test failed');
    return {
      ok: false, latencyMs: Date.now() - t0, code, kind,
      ...(modelMissing(err, upstream) ? { missing: true as const } : {}),
      ...(named ? { connection: model.connectionLabel } : {}),
      detail: finalDetail, error: finalDetail,
    };
  }
}
