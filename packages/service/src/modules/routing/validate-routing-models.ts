import type { RoutingPolicy } from '@routerly/shared';
import { listEffectiveModelsIncludingDisabled } from '../provider/list-effective.js';

interface RoutingModelSource {
  routingModelId?: string | undefined;
  fallbackRoutingModelIds?: string[] | undefined;
  policies?: RoutingPolicy[] | undefined;
  guardrails?: { rules?: { config?: unknown }[] | undefined } | undefined;
}

/** Judge/embedding model ids of guardrail rules (topic, moderation, semantic): also non pass-through calls. */
function guardrailModelRefs(src: RoutingModelSource): string[] {
  const ids: unknown[] = [];
  for (const r of src.guardrails?.rules ?? []) {
    const c = (r.config ?? {}) as { modelId?: unknown; embeddingModelId?: unknown; fallbackModelIds?: unknown };
    ids.push(c.modelId, c.embeddingModelId, ...(Array.isArray(c.fallbackModelIds) ? c.fallbackModelIds : []));
  }
  return ids.filter((id): id is string => typeof id === 'string' && id !== '');
}

/** Embedding model ids of `semantic-intent` policies: resolved through the registry too. */
function semanticIntentModelRefs(src: RoutingModelSource): string[] {
  return (src.policies ?? []).flatMap(p => {
    const id = p.type === 'semantic-intent' ? (p.config as { embedding_model?: unknown } | undefined)?.embedding_model : undefined;
    return typeof id === 'string' && id !== '' ? [id] : [];
  });
}

/** Every model id used to *score* candidates: router-level fields and `llm` policy config. */
export function routingModelRefs(src: RoutingModelSource): string[] {
  const ids = [src.routingModelId, ...(src.fallbackRoutingModelIds ?? [])];
  for (const p of src.policies ?? []) {
    if (p.type !== 'llm') continue;
    ids.push(p.config?.routingModelId, ...(Array.isArray(p.config?.fallbackModelIds) ? p.config.fallbackModelIds : []));
  }
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && id !== ''))];
}

/**
 * Write-time check: a routing model resolves only through the model registry
 * (llm policy `allModels.find`), so an unregistered id can never work. Only ids
 * the write adds are checked, so a legacy record stays editable. Returns the
 * 400 message, or `null` when valid.
 */
export async function validateRoutingModels(next: RoutingModelSource, previous?: RoutingModelSource): Promise<string | null> {
  const before = (src?: RoutingModelSource) => (src ? new Set([...routingModelRefs(src), ...guardrailModelRefs(src), ...semanticIntentModelRefs(src)]) : new Set<string>());
  const already = before(previous);
  const routing = routingModelRefs(next).filter(id => !already.has(id));
  const guard = guardrailModelRefs(next).filter(id => !already.has(id));
  const semantic = semanticIntentModelRefs(next).filter(id => !already.has(id));
  const added = [...new Set([...routing, ...guard, ...semantic])];
  if (added.length === 0) return null;
  const byId = new Map((await listEffectiveModelsIncludingDisabled()).map(m => [m.id, m]));
  const unknown = routing.filter(id => !byId.has(id));
  if (unknown.length > 0) return `Routing model${unknown.length > 1 ? 's' : ''} not in the model registry: ${unknown.join(', ')}`;
  const unknownGuard = [...new Set(guard.filter(id => !byId.has(id)))];
  if (unknownGuard.length > 0) return `Guardrail model${unknownGuard.length > 1 ? 's' : ''} not in the model registry: ${unknownGuard.join(', ')}`;
  const unknownSem = [...new Set(semantic.filter(id => !byId.has(id)))];
  if (unknownSem.length > 0) return `Embedding model${unknownSem.length > 1 ? 's' : ''} not in the model registry: ${unknownSem.join(', ')}`;
  // anthropic-oauth models are allowed: the adapter sends the Claude Code identity Anthropic requires (ROUT-936).
  return null;
}
