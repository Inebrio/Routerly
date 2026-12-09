import { ollamaThinkingLevels, type DetectedDefaults, type DetectFailure, type ModelInstance, type ProviderConnection, type ReasoningDetectSummary } from '@routerly/shared';
import { readConfig, updateConfig } from '../config/loader.js';
import { mapLimit } from '../../lib/map-limit.js';
import { resolveEffectiveModel } from './resolve.js';

/** Providers whose server answers /api/show (ROUT-1044). Every other provider is never probed. */
const OLLAMA_PROVIDERS = new Set(['ollama', 'ollama-cloud']);
const TIMEOUT_MS = 5000;
const CONCURRENCY = 4;
/** Outcomes that say the server itself is unusable: the other models of the connection are not probed. */
const CONNECTION_FAILURES = new Set<DetectFailure>(['offline', 'timeout', 'unauthorized']);

export const isOllamaProvider = (providerId: string): boolean => OLLAMA_PROVIDERS.has(providerId);

/** Reasoning declared by an /api/show body; null when it has no `capabilities` list (Ollama too old to say). */
export function parseOllamaShow(body: unknown, now: Date): DetectedDefaults | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as { capabilities?: unknown; model_info?: Record<string, unknown>; details?: { family?: unknown } };
  if (!Array.isArray(b.capabilities)) return null;
  const at = now.toISOString();
  if (!b.capabilities.includes('thinking')) return { thinking: false, source: 'ollama', at };
  const arch = b.model_info?.['general.architecture'] ?? b.details?.family;
  const levels = ollamaThinkingLevels(typeof arch === 'string' ? arch : undefined);
  return { thinking: true, ...(levels ? { levels } : {}), source: 'ollama', at };
}

/** The native API sits next to the OpenAI-compatible one: `<base>/v1` -> `<base>/api/show`. */
export function ollamaShowUrl(endpoint: string | undefined): string {
  const base = (endpoint || 'http://localhost:11434').replace(/\/+$/, '').replace(/\/v1$/, '');
  return `${base}/api/show`;
}

export interface DetectOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  now?: () => Date;
}

export type DetectResult = { ok: true; detected: DetectedDefaults } | { ok: false; reason: DetectFailure };

/**
 * Asks the model's Ollama server whether it reasons. Uses the endpoint and key the adapter uses
 * (resolveEffectiveModel). Never throws and never reports the key: the outcome is a reason code only.
 */
export async function detectModelReasoning(
  instance: ModelInstance,
  connection: ProviderConnection,
  opts: DetectOptions = {},
): Promise<DetectResult> {
  const model = resolveEffectiveModel(instance, connection);
  const signal = AbortSignal.timeout(opts.timeoutMs ?? TIMEOUT_MS);
  let res: Response;
  try {
    res = await (opts.fetchImpl ?? fetch)(ollamaShowUrl(model.endpoint), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(model.apiKey ? { authorization: `Bearer ${model.apiKey}` } : {}) },
      body: JSON.stringify({ model: model.upstreamModelId }),
      signal,
    });
  } catch {
    return { ok: false, reason: signal.aborted ? 'timeout' : 'offline' };
  }
  if (res.status === 401 || res.status === 403) return { ok: false, reason: 'unauthorized' };
  if (res.status === 404) return { ok: false, reason: 'not_found' };
  if (!res.ok) return { ok: false, reason: 'bad_response' };
  let body: unknown;
  try { body = await res.json(); } catch { return { ok: false, reason: signal.aborted ? 'timeout' : 'bad_response' }; }
  const detected = parseOllamaShow(body, (opts.now ?? (() => new Date()))());
  return detected ? { ok: true, detected } : { ok: false, reason: 'bad_response' };
}

export interface RefreshFilter {
  connectionId?: string;
  modelIds?: string[];
  /** Only connections with the catalog sync on (the periodic tick). */
  catalogSyncOnly?: boolean;
}

const sameDetection = (a: DetectedDefaults | undefined, b: DetectedDefaults): boolean =>
  a !== undefined && a.thinking === b.thinking && JSON.stringify(a.levels) === JSON.stringify(b.levels);

/**
 * Probes the models of enabled ollama/ollama-cloud connections and stores what each declares in
 * `detectedDefaults`, and nothing else: capabilities and fieldOverrides are never touched. A failed probe
 * keeps the previous value. Per connection the first model is probed alone: when the server is down
 * (offline, timeout, unauthorized) the others get the same outcome without a call, so a stopped Ollama
 * costs one timeout. One write for the whole run, only onto models still bound as when probed.
 */
export async function refreshDetectedReasoning(filter: RefreshFilter = {}, opts: DetectOptions = {}): Promise<ReasoningDetectSummary> {
  const summary: ReasoningDetectSummary = { detected: [], unchanged: [], failed: [] };
  const [connections, instances] = await Promise.all([readConfig('connections'), readConfig('instances')]);
  const wanted = filter.modelIds ? new Set(filter.modelIds) : undefined;
  const results = new Map<string, { instance: ModelInstance; detected: DetectedDefaults }>();

  for (const connection of connections) {
    if (!isOllamaProvider(connection.providerId) || connection.enabled === false) continue;
    if (filter.connectionId !== undefined && connection.id !== filter.connectionId) continue;
    if (filter.catalogSyncOnly && connection.catalogSync !== true) continue;
    const models = instances.filter(i => i.connectionId === connection.id && (!wanted || wanted.has(i.id)));
    if (!models.length) continue;

    const record = (instance: ModelInstance, r: DetectResult) => {
      if (!r.ok) summary.failed.push({ modelId: instance.id, reason: r.reason });
      else if (sameDetection(instance.detectedDefaults, r.detected)) summary.unchanged.push(instance.id);
      else { summary.detected.push(instance.id); results.set(instance.id, { instance, detected: r.detected }); }
    };
    const [first, ...rest] = models;
    const firstResult = await detectModelReasoning(first!, connection, opts);
    record(first!, firstResult);
    if (!firstResult.ok && CONNECTION_FAILURES.has(firstResult.reason)) {
      for (const i of rest) summary.failed.push({ modelId: i.id, reason: firstResult.reason });
      continue;
    }
    const restResults = await mapLimit(rest, CONCURRENCY, i => detectModelReasoning(i, connection, opts));
    rest.forEach((i, idx) => record(i, restResults[idx]!));
  }

  if (results.size) {
    await updateConfig('instances', (current) => {
      let changed = false;
      const next = current.map((i) => {
        const r = results.get(i.id);
        // Rebound or renamed while probing: the answer is about another model.
        if (!r || i.connectionId !== r.instance.connectionId || i.upstreamModelId !== r.instance.upstreamModelId) return i;
        changed = true;
        return { ...i, detectedDefaults: r.detected };
      });
      return changed ? next : current;
    });
  }
  return summary;
}

/** Background probe after a write (create, import, rebind): the response does not wait; a failure is logged by reason only. */
export function refreshDetectedReasoningInBackground(filter: RefreshFilter, log?: { warn: (msg: string) => void }): void {
  void refreshDetectedReasoning(filter).then(
    (s) => { for (const f of s.failed) log?.warn(`reasoning probe of ${f.modelId}: ${f.reason}`); },
    (e: unknown) => log?.warn(`reasoning probe failed: ${e instanceof Error ? e.name : 'error'}`),
  );
}
