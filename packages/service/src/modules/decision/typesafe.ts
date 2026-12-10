import { providersConf, type ModelConfig } from '@routerly/shared';
import type { DecisionAnswer, DecisionOptions, DecisionQuestion, DecisionResult } from './types.js';

// Spec: https://docs.typesafe.ai/api.md (checked 2026-11-05)
const DEFAULT_TIMEOUT_MS = 60_000;

function errorDetail(body: unknown): string | undefined {
  const d = (body as { detail?: unknown } | null)?.detail;
  if (typeof d === 'string') return d;
  if (Array.isArray(d)) {
    const msg = (d[0] as { msg?: unknown } | undefined)?.msg;
    return typeof msg === 'string' ? msg : undefined;
  }
  const msg = (d as { message?: unknown } | null | undefined)?.message;
  return typeof msg === 'string' ? msg : undefined;
}

function parseAnswer(name: string, a: Record<string, unknown>): DecisionAnswer {
  if (a['type'] === 'noul' && typeof a['noul'] === 'number') return { type: 'noul', probability: a['noul'] };
  if (a['type'] === 'choice' && typeof a['choice'] === 'string') {
    return { type: 'choice', choice: a['choice'], confidence: Number(a['confidence'] ?? 0), probabilities: (a['probabilities'] ?? {}) as Record<string, number> };
  }
  if (a['type'] === 'score' && typeof a['score'] === 'number') {
    return { type: 'score', score: a['score'], confidence: Number(a['confidence'] ?? 0), probabilities: (a['probabilities'] ?? {}) as Record<string, number> };
  }
  throw new Error(`Unexpected answer for question "${name}"`);
}

export async function typesafeDecide(
  model: ModelConfig,
  state: string,
  questions: Record<string, DecisionQuestion>,
  opts: DecisionOptions = {},
): Promise<DecisionResult> {
  const t0 = Date.now();
  const base = (model.endpoint ?? providersConf.typesafe.endpoint).replace(/\/+$/, '');
  // /v1 is part of the default endpoint; the vendor path is /v1/systemone.
  const url = `${base.replace(/\/v1$/, '')}/v1/systemone`;
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${model.apiKey ?? ''}` },
    body: JSON.stringify({ model: model.upstreamModelId ?? model.id, state, questions }),
    signal: opts.signal
      ? AbortSignal.any([opts.signal, AbortSignal.timeout(opts.timeoutMs ?? model.timeout ?? DEFAULT_TIMEOUT_MS)])
      : AbortSignal.timeout(opts.timeoutMs ?? model.timeout ?? DEFAULT_TIMEOUT_MS),
  });
  let body: unknown = null;
  try {
    body = await res.json();
  } catch (err) {
    // On an answer we need the body: its failure (our deadline, a dropped connection) is the failure of the call.
    // On an HTTP error the status is the failure and must not be lost.
    if (res.ok) throw err instanceof SyntaxError ? new Error('Malformed response: the answer is not JSON') : err;
  }
  if (!res.ok) {
    // The status, headers and body travel with the error: the resilience layer reads a 429 and its retry-after (ROUT-1086).
    throw Object.assign(new Error(`HTTP ${res.status}: ${errorDetail(body) ?? res.statusText}`), {
      status: res.status,
      headers: Object.fromEntries(res.headers.entries()),
      ...(body !== null ? { error: body } : {}),
    });
  }
  const b = body as { model?: string; answers?: Record<string, Record<string, unknown>>; usage?: { input_tokens?: number; output_tokens?: number } } | null;
  if (!b?.answers || typeof b.answers !== 'object') throw new Error('Malformed response: missing answers');
  const answers: Record<string, DecisionAnswer> = {};
  for (const [name, a] of Object.entries(b.answers)) answers[name] = parseAnswer(name, a);
  return {
    model: b.model ?? model.upstreamModelId ?? model.id,
    answers,
    inputTokens: b.usage?.input_tokens ?? 0,
    outputTokens: b.usage?.output_tokens ?? 0,
    latencyMs: Date.now() - t0,
  };
}
