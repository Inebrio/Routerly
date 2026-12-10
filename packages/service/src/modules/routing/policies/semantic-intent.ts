import type { ModelConfig, SemanticIntentConfig } from '@routerly/shared';
import { classifyIntent } from '../intent/classifier.js';
import { embeddingTypeFor } from '../../embeddings/dispatch.js';
import { trackUsage } from '../../usage/tracker.js';
import { listEffectiveModels } from '../../provider/list-effective.js';
import { catalogFetcher } from '../../catalog/fetcher.js';
import { evaluatePrivacy } from '../privacy.js';
import type { PolicyFn } from './types.js';
import { lastUserText } from '../request-content.js';
import { getResilienceStore } from '../../resilience/index.js';
import { timedBlock } from '../../resilience/routing.js';
import { emitResilienceBlocked } from '../../resilience/trace.js';
import { classifyUpstreamError } from '../../resilience/classifier.js';
import { handleProviderResult, upstreamResponseFromError } from '../../reverse-proxy/execute.js';

/** Lookup input cost (per 1M tokens) for an embedding model from the live catalog. */
async function getEmbeddingInputCost(provider: string, modelId: string): Promise<number> {
  try {
    const catalog = await catalogFetcher.get(process.env['npm_package_version'] ?? '0.0.0');
    const modelConf = catalog[provider]?.models?.find((m: { id: string }) => m.id === modelId);
    return modelConf?.input ?? 0;
  } catch {
    return 0;
  }
}

/**
 * Policy: semantic-intent
 *
 * Classifies the incoming request by semantic intent using embeddings,
 * then restricts the candidate pool to the models mapped to that intent.
 *
 * Classification outcomes:
 *  - `confident`  → hard-filter candidates to the matched intent's model pool.
 *  - `ambiguous`  → merge the candidate pools of the top-2 intents.
 *  - `unknown`    → pass all candidates through unchanged (no filtering).
 *
 * The policy emits trace entries with classification details so that
 * the routing decision is visible in the real-time trace stream.
 *
 * This policy is designed to run *before* scoring policies (cheapest,
 * performance, etc.) so that they operate only within the narrowed pool.
 */
export const semanticIntentPolicy: PolicyFn = async ({
  request,
  candidates,
  config,
  log,
  emit,
  routerId,
  token,
  traceId,
  privacy,
  auxiliary,
}) => {
  const cfg = config as SemanticIntentConfig | undefined;

  // ── Validate config ────────────────────────────────────────────────────────
  if (!cfg?.embedding_provider || !cfg?.embedding_model || !cfg?.intents) {
    log?.warn({ cfg }, 'semantic-intent policy: misconfigured, passing all candidates through');
    emit?.({
      panel: 'router-response',
      message: 'policy:semantic-intent:misconfigured',
      details: {
        reason: 'Missing embedding_provider, embedding_model, or intents — passing all candidates through.',
      },
    });
    return {
      routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })),
    };
  }

  // An accessory request's text is not sent to any model, the embedding one included (ROUT-1110).
  if (auxiliary) {
    emit?.({ panel: 'router-response', message: 'policy:semantic-intent:abstained', details: { reason: 'accessory_request', kind: auxiliary } });
    return {
      routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })),
    };
  }

  // ── Extract user message text ──────────────────────────────────────────────
  const userText = lastUserText(request);

  if (!userText || userText.trim().length === 0) {
    // Nothing to classify — pass all candidates through.
    return {
      routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })),
    };
  }

  log?.info({
    candidates: candidates.map(c => ({ id: c.model.id, provider: c.model.provider })),
    intentCount: Object.keys(cfg.intents).length,
    embeddingModel: cfg.embedding_model,
  }, 'semantic-intent policy: input');

  // ── Resolve embedding credentials from model registry ─────────────────────
  // The dashboard saves embedding_provider/embedding_model but not apiKey/endpoint.
  // Look them up from models.json so classifyIntent doesn't get a 401.
  let resolvedCfg: SemanticIntentConfig = cfg;
  let registeredInputCost = 0;
  let registeredCost: ModelConfig['cost'];
  // The registered embedding model, for the resilience record of the call (ROUT-1086).
  let embeddingEntry: ModelConfig | undefined;
  {
    // routing-adjacent: embedding model must be on an enabled connection
    const allModels = await listEffectiveModels();
    const modelEntry = allModels.find((m: { id: string }) => m.id === cfg.embedding_model);
    if (!modelEntry) {
      log?.warn({ embeddingModel: cfg.embedding_model }, 'semantic-intent policy: embedding model not in registry, passing all candidates through');
      return { routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })) };
    }
    // The text must not leave for an embedding model the requirements exclude: same outcome as a failed
    // classification (candidates unscored), without the call.
    if (privacy) {
      const { eligible, reasons } = evaluatePrivacy(modelEntry.effectivePrivacy, privacy);
      if (!eligible) {
        log?.info({ embeddingModel: cfg.embedding_model, reasons }, 'semantic-intent policy: embedding model excluded by privacy requirements, passing all candidates through');
        emit?.({ panel: 'router-response', message: 'privacy:blocked', details: { modelId: modelEntry.id, callType: 'routing', reasons } });
        return { routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })) };
      }
    }
    // The registry id is namespaced (`openai/text-embedding-3-small`); the provider wants the upstream name.
    // upstreamModelId defaults to the registry id when unset, so strip the prefix in that case too.
    const rawUpstream = modelEntry.upstreamModelId ?? modelEntry.id;
    const upstreamModel = rawUpstream === modelEntry.id && rawUpstream.includes('/')
      ? rawUpstream.split('/').slice(1).join('/')
      : rawUpstream;
    // Resilience (ROUT-1086): an embedding model in cooldown or lockout is not called; the candidates pass unscored.
    const block = timedBlock(getResilienceStore(), modelEntry);
    if (block) {
      emitResilienceBlocked(emit, modelEntry.id, 'routing', block);
      return { routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })) };
    }
    embeddingEntry = modelEntry;
    registeredInputCost = modelEntry.cost?.inputPerMillion ?? 0;
    registeredCost = modelEntry.cost;
    resolvedCfg = {
      ...cfg,
      embedding_model: upstreamModel,
      // The registered model decides the call dialect (ollama vs openai-compatible); the saved field can be stale.
      ...(modelEntry.provider ? { embedding_provider: embeddingTypeFor(modelEntry.provider) } : {}),
      ...(modelEntry.apiKey ? { embedding_api_key: modelEntry.apiKey } : {}),
      ...(modelEntry.endpoint ? { embedding_endpoint: modelEntry.endpoint } : {}),
    };
  }

  // ── Classify ───────────────────────────────────────────────────────────────
  let classifyResult;
  try {
    const t0 = Date.now();
    classifyResult = await classifyIntent(userText, resolvedCfg);
    const latencyMs = Date.now() - t0;
    if (embeddingEntry) handleProviderResult(embeddingEntry, true, undefined, routerId ?? '', log);

    // Track the embedding API call as a routing-type usage record so it appears
    // in the dashboard alongside llm-policy routing calls.
    // The embedding model is not in models.json, so we build a synthetic ModelConfig.
    if (routerId) {
      // Registered price first; catalog lookup uses the upstream name (the catalog is not keyed by registry id).
      const inputPerMillion = registeredInputCost
        || await getEmbeddingInputCost(resolvedCfg.embedding_provider, resolvedCfg.embedding_model);
      await trackUsage({
        routerId,
        model: {
          id: cfg.embedding_model,
          name: cfg.embedding_model,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
          provider: resolvedCfg.embedding_provider as any,
          endpoint: resolvedCfg.embedding_endpoint ?? '',
          // The registered price as a whole (ROUT-1323): the tracker applies its time-of-day window and tiers.
          cost: registeredInputCost && registeredCost ? registeredCost : { inputPerMillion, outputPerMillion: 0 },
        },
        inputTokens: classifyResult.inputTokens,
        outputTokens: 0,
        latencyMs,
        outcome: 'success',
        callType: 'routing',
        purpose: 'semantic-intent',
        requestType: 'embedding',
        token,
        ...(traceId !== undefined ? { traceId } : {}),
      }).catch(() => {});
    }
  } catch (err) {
    // Embedding call failed — degrade gracefully, pass all candidates. The fault feeds the resilience store (ROUT-1086).
    if (embeddingEntry) {
      handleProviderResult(embeddingEntry, false, classifyUpstreamError(err, upstreamResponseFromError(err)), routerId ?? '', log);
    }
    log?.warn({ err: err instanceof Error ? err.message : String(err) }, 'semantic-intent policy: embedding error, passing all candidates through');
    emit?.({
      panel: 'router-response',
      message: 'policy:semantic-intent:error',
      details: { error: err instanceof Error ? err.message : String(err) },
    });
    return {
      routing: candidates.map(c => ({ model: c.model.id, point: 1.0 })),
    };
  }

  const classification = classifyResult.classification;

  log?.info({
    topIntent: classification.topIntent,
    topScore: classification.topScore,
    status: classification.status,
  }, 'semantic-intent policy: classification');
  emit?.({
    panel: 'router-response',
    message: 'policy:semantic-intent:classification',
    details: {
      topIntent: classification.topIntent,
      topScore: classification.topScore,
      secondIntent: classification.secondIntent,
      secondScore: classification.secondScore,
      margin: classification.margin,
      status: classification.status,
    },
  });

  // ── Build the allowed model set ────────────────────────────────────────────
  const candidateIds = new Set(candidates.map(c => c.model.id));

  const resolvePool = (intentName: string | null): Set<string> => {
    if (!intentName) return candidateIds;
    const intentDef = cfg.intents[intentName];
    if (!intentDef) return candidateIds;
    // Only keep models that are both in the intent pool AND in the router's candidate list.
    const pool = new Set(intentDef.candidate_models.filter(id => candidateIds.has(id)));
    // If the intent's candidate_models are all unknown (not in router), fall back to all.
    return pool.size > 0 ? pool : candidateIds;
  };

  let allowedIds: Set<string>;

  switch (classification.status) {
    case 'confident': {
      allowedIds = resolvePool(classification.topIntent);
      break;
    }
    case 'ambiguous': {
      // Merge top-2 intent pools.
      const pool1 = resolvePool(classification.topIntent);
      const pool2 = resolvePool(classification.secondIntent);
      allowedIds = new Set([...pool1, ...pool2]);
      break;
    }
    case 'unknown':
    default: {
      // No filtering.
      allowedIds = candidateIds;
      break;
    }
  }

  const routing = candidates.map(c => ({
    model: c.model.id,
    point: allowedIds.has(c.model.id) ? 1.0 : 0.0,
    intent: classification.topIntent,
    intentStatus: classification.status,
  }));

  const excludes = routing.filter(r => r.point === 0.0).map(r => r.model);

  log?.info({
    allowed: [...allowedIds],
    excluded: excludes,
    status: classification.status,
  }, 'semantic-intent policy: result');
  emit?.({
    panel: 'router-response',
    message: 'policy:semantic-intent:result',
    details: {
      allowed: [...allowedIds],
      excluded: excludes,
      status: classification.status,
    },
  });

  return { routing, ...(excludes.length > 0 ? { excludes } : {}) };
};
