import { randomBytes } from 'node:crypto';
import { PASSTHROUGH_MODEL_ID, type ApiErrorBody, type PassthroughException, type RouterKind } from '@routerly/shared';

export interface ValidatePassthroughModelsParams {
  /** Resolved kind the router is being saved as (already defaulted to 'router' by the caller if absent). */
  kind: RouterKind;
  /** The model list as it will be stored — already normalized by the caller (api.ts) for the resolved kind. */
  models: { modelId: string; prompt?: string }[] | undefined;
}

/**
 * Validates a passthrough-kind router's model list carries exactly one
 * pass-through entry (`modelId === PASSTHROUGH_MODEL_ID`), alongside zero or
 * more real `RouterModelRef`s. Returns the status/message to send as
 * `{ error: message }`, or `null` when valid (or `kind !== 'passthrough'`,
 * where no pseudo-entry check applies here — the caller strips any sentinel
 * from non-passthrough submissions before this runs).
 */
export function validatePassthroughModels(
  params: ValidatePassthroughModelsParams,
): { status: number; message: string } | null {
  const { kind, models } = params;
  if (kind !== 'passthrough') return null;

  const count = (models ?? []).filter((m) => m.modelId === PASSTHROUGH_MODEL_ID).length;

  if (count === 0) {
    return { status: 400, message: "A passthrough router's model list must include the pass-through entry" };
  }
  if (count > 1) {
    return { status: 400, message: 'A passthrough router can have only one pass-through entry' };
  }

  return null;
}

export interface ValidatePassthroughExceptionsParams {
  kind: RouterKind;
  /** The model list as it will be stored (sentinel included for passthrough). */
  models: { modelId: string }[] | undefined;
  /** The exception list as it will be stored (the body's, or the stored one when the body omits it). */
  exceptions: PassthroughException[] | undefined;
}

/**
 * Validates a passthrough router's exception rules: only on `passthrough`,
 * every target one of the router's real models (never the sentinel), no
 * duplicate `match`. Business-rule violations are 422 in the management API
 * error contract (`{ error, message, fields }`), with the offending field path.
 */
export function validatePassthroughExceptions(
  params: ValidatePassthroughExceptionsParams,
): { status: number; body: ApiErrorBody } | null {
  const { kind, models, exceptions } = params;
  if (!exceptions?.length) return null;
  if (kind !== 'passthrough') {
    return {
      status: 422,
      body: { error: 'exceptions_not_supported', message: 'Exceptions are only supported on passthrough routers', fields: [{ path: 'exceptions', message: 'Only passthrough routers support exceptions' }] },
    };
  }
  const real = new Set((models ?? []).map((m) => m.modelId).filter((id) => id !== PASSTHROUGH_MODEL_ID));
  const seen = new Set<string>();
  for (const [i, rule] of exceptions.entries()) {
    if (!real.has(rule.targetModelId)) {
      const message = `Target "${rule.targetModelId}" is not a model of this router`;
      return { status: 422, body: { error: 'exception_target_not_in_router', message, fields: [{ path: `exceptions[${i}].targetModelId`, message }] } };
    }
    if (seen.has(rule.match)) {
      const message = `Duplicate match "${rule.match}"`;
      return { status: 422, body: { error: 'exception_duplicate_match', message, fields: [{ path: `exceptions[${i}].match`, message }] } };
    }
    seen.add(rule.match);
  }
  return null;
}

/**
 * Gives every rule a stable id: a client-supplied id is kept when unique, a missing or
 * clashing one gets a fresh uuid. Ids are never derived from `match` or position.
 */
export function normalizeExceptionIds(
  rules: { id?: string | undefined; match: string; targetModelId: string }[],
  newId: () => string,
): PassthroughException[] {
  const used = new Set<string>();
  return rules.map((r) => {
    const id = r.id && !used.has(r.id) ? r.id : newId();
    used.add(id);
    return { id, match: r.match, targetModelId: r.targetModelId };
  });
}

/** Short readable rule id (`exc_` + 10 hex), unique per router by construction of normalizeExceptionIds. */
export const newExceptionId = (): string => `exc_${randomBytes(5).toString('hex')}`;
