import type { ModelConfig } from '@routerly/shared';
import { upstreamModelName } from './compat/normalize.js';

/**
 * The bare model name the provider knows, with only the model's own prefix removed.
 *
 * Instance ids are namespaced (`anthropic/claude-haiku-4-5`) and `upstreamModelId`
 * is stored namespaced too — both the connections migration and POST /api/models
 * default it to the full instance id — so the prefix has to come off before the
 * name goes upstream, or Anthropic answers 404 `model: anthropic/claude-haiku-4-5`.
 * Only the model's own provider prefix is stripped: a name that legitimately
 * contains a slash (`fauxpaslife/arch-router:1.5b`) is left alone.
 */
export function bareUpstreamName(model: ModelConfig): string {
  const raw = model.upstreamModelId ?? model.id;
  const prefix = `${model.id.split('/')[0]}/`;
  const stripped = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw;
  return stripped || model.id;
}

/** True when a client that wrote `wanted` named this model: its id, its upstream id, or the id without a prefix. */
export function matchesModelName(model: ModelConfig, wanted: string): boolean {
  return model.id === wanted || model.upstreamModelId === wanted || model.id.endsWith(`/${wanted}`);
}

const SNAPSHOT_DATE = /-(\d{8}|\d{4}-\d{2}-\d{2})$/;

/** `name` and `name-20250929` (or `-2025-09-29`): the alias and a dated snapshot. Two different dates are two models. */
function isAliasAndSnapshot(a: string, b: string): boolean {
  const datedA = SNAPSHOT_DATE.test(a);
  if (datedA === SNAPSHOT_DATE.test(b)) return false;
  return datedA ? a.replace(SNAPSHOT_DATE, '') === b : b.replace(SNAPSHOT_DATE, '') === a;
}

/**
 * Every model of `models` that the requested name designates, by the first rule that finds any:
 * the exact id; a name the provider knows (clients such as Claude Code send it without the prefix);
 * an alias and its dated snapshot. Several connections of one model are all returned.
 */
export function modelsNamed<M extends ModelConfig>(requested: string, models: M[]): M[] {
  const exact = models.filter((m) => m.id === requested);
  if (exact.length > 0) return exact;
  const names = (m: M): string[] => [upstreamModelName(m), bareUpstreamName(m)];
  const named = models.filter((m) => matchesModelName(m, requested) || names(m).includes(requested));
  if (named.length > 0) return named;
  return models.filter((m) => [m.id, ...names(m)].some((n) => isAliasAndSnapshot(n, requested)));
}
