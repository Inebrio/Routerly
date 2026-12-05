import type { RouterModelRef } from '@routerly/shared';

/**
 * Rows of a router's target-model list when a write replaces the list (ROUT-1116).
 *
 * The body manages `modelId` and `prompt` only. Every other field of a row
 * (`enabled`, `limits`, `limitsMode`, `thresholds`) belongs to the stored row:
 * the stored row with the same `modelId` keeps them, so a reorder or a prompt
 * edit does not wipe them. Stored rows are consumed in order of occurrence, so
 * a legacy list that repeats a model keeps each row's own fields. A row the
 * body does not name is dropped; a model added by the body starts without
 * fields. Only the stored value wins: fields sent by the body are ignored.
 */
export function mergeRouterModelRows(
  body: ReadonlyArray<{ modelId: string; prompt?: string }>,
  stored: ReadonlyArray<RouterModelRef>,
): RouterModelRef[] {
  const pool = new Map<string, RouterModelRef[]>();
  for (const row of stored) {
    const list = pool.get(row.modelId) ?? [];
    list.push(row);
    pool.set(row.modelId, list);
  }
  return body.map((m) => {
    const previous = pool.get(m.modelId)?.shift();
    const { prompt: _previousPrompt, ...kept } = previous ?? ({} as RouterModelRef);
    return { ...kept, modelId: m.modelId, ...(m.prompt ? { prompt: m.prompt } : {}) };
  });
}
