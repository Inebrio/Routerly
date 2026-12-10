import { z } from 'zod';
import { normalizeCapabilities, servingKind, SELECTABLE_KINDS, kindConflict, capabilitiesForKind, classifyById, THINKING_LEVELS, reasoningSettingError, type DetectedDefaults, type ModelCapabilities, type ProviderId, type SelectableKind } from '@routerly/shared';
import { getProviderDescriptor } from '../provider/descriptor.js';

/**
 * Management-API input for a model's capabilities. `functionCalling` is the legacy name of `tools`.
 * `decision` (ROUT-1105) is declared by the operator on any provider whose endpoint answers the decision
 * questions over chat; a decision provider (TypeSafe) forces it on in resolve.ts, whatever is stored.
 */
export const capabilitiesSchema = z.object({
  tools: z.boolean().optional(),
  functionCalling: z.boolean().optional(),
  thinking: z.boolean().optional(),
  /** Default reasoning level (ROUT-1044), checked against the detected levels by reasoningSettingError. */
  thinkingLevel: z.enum(THINKING_LEVELS).optional(),
  vision: z.boolean().optional(),
  json: z.boolean().optional(),
  embedding: z.boolean().optional(),
  streaming: z.boolean().optional(),
  audio: z.boolean().optional(),
  reasoningEffort: z.boolean().optional(),
  verbosity: z.boolean().optional(),
  decision: z.boolean().optional(),
}).strict();

/**
 * The stored form of validated capabilities: canonical `tools`; `decision` only when declared true (never stored
 * as false, so "off" is the absence of the flag and the model is a chat model again). Empty means "none declared".
 */
export function toStoredCapabilities(input: z.infer<typeof capabilitiesSchema>): ModelCapabilities | undefined {
  const { decision, ...rest } = normalizeCapabilities(input as ModelCapabilities);
  const stored = decision === true ? { ...rest, decision: true } : rest;
  return Object.keys(stored).length > 0 ? stored : undefined;
}

/**
 * 400 body when a write sets a reasoning default the Ollama detection excludes (ROUT-1322). `detected` is the
 * stored detection only while the model keeps its connection and upstream id; a create has none, so it never refuses.
 */
export function reasoningRefusal(next: ModelCapabilities | undefined, stored: ModelCapabilities | undefined, detected: DetectedDefaults | undefined) {
  const e = reasoningSettingError(next, stored, detected);
  return e ? { error: 'validation_failed' as const, message: e.message, fields: [e] } : null;
}

type KindError = { error: 'validation_failed'; code?: 'kind_not_supported' | 'kind_conflict'; message: string; fields: { path: string; message: string }[] };

const kindError = (message: string, code?: KindError['code']): { error: KindError } =>
  ({ error: { error: 'validation_failed', ...(code ? { code } : {}), message, fields: [{ path: 'kind', message }] } });

/**
 * Capabilities a model write stores, from the body's `kind` (ROUT-1106). One rule for POST/PUT /api/models,
 * POST/PATCH /api/instances, the catalog import and the MCP tool:
 * - `kind` absent: `base` is kept; on create an embedding id with no declared flag is stored as embedding.
 * - `kind` present: refused when not chat/embedding/decision, when a decision provider (TypeSafe) gets another kind,
 *   or when `declared` (the body's capabilities) says the opposite; otherwise applied to `base`.
 * `pin` = the operator chose the type: the caller pins `fieldOverrides.capabilities` so the catalog sync keeps it.
 */
export function resolveModelKind(input: {
  kind: unknown;
  declared?: { embedding?: boolean | undefined; decision?: boolean | undefined } | null | undefined;
  base: ModelCapabilities | undefined;
  upstreamId: string;
  provider: string | undefined;
  create: boolean;
}): { capabilities: ModelCapabilities | undefined; pin: boolean; kind?: SelectableKind } | { error: KindError } {
  if (input.kind === undefined) {
    return { capabilities: input.create ? classifyById(input.base, input.upstreamId) : input.base, pin: false };
  }
  const parsed = z.enum(SELECTABLE_KINDS).safeParse(input.kind);
  if (!parsed.success) return kindError(`kind must be one of: ${SELECTABLE_KINDS.join(', ')}`);
  const kind = parsed.data;
  if (kind !== 'decision' && input.provider && getProviderDescriptor(input.provider as ProviderId)?.nativeCapabilities.decision === true) {
    return kindError(`provider "${input.provider}" only serves decision models`, 'kind_not_supported');
  }
  if (kindConflict(kind, input.declared)) {
    return kindError(`kind "${kind}" conflicts with the capabilities in the request`, 'kind_conflict');
  }
  return { capabilities: capabilitiesForKind(input.base, kind, input.upstreamId), pin: true, kind };
}

/**
 * Kind of a stored instance as routing serves it: a decision provider (TypeSafe) forces decision in resolve.ts
 * whatever is stored, so the answer follows the provider too (ROUT-1106).
 */
export function instanceKind(i: { id: string; upstreamModelId?: string; capabilities?: ModelCapabilities | undefined }, provider: string | undefined): SelectableKind {
  if (provider && getProviderDescriptor(provider as ProviderId)?.nativeCapabilities.decision === true) return 'decision';
  return servingKind({ id: i.upstreamModelId || i.id, capabilities: i.capabilities });
}
