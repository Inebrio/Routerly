import type { FastifyReply } from 'fastify';
import { API_ERROR_MESSAGES, API_ERROR_REASONS } from '@routerly/shared';
import type { ApiErrorBody, ApiErrorCode, ApiErrorField, ApiErrorMessageCode, ApiErrorParams, ApiErrorPlaceholder, ApiErrorReason, Permission } from '@routerly/shared';
import { redactSecrets } from './redact-secrets.js';

type Args<C extends ApiErrorMessageCode> = [ApiErrorPlaceholder<C>] extends [never]
  ? [params?: Record<string, never>, fields?: ApiErrorField[]]
  : [params: Record<ApiErrorPlaceholder<C>, string | number>, fields?: ApiErrorField[]];

/** The code a catalog entry answers with: a variant answers with the code it is a sentence of. */
type CodeOf<C extends ApiErrorMessageCode> = C extends ApiErrorReason ? (typeof API_ERROR_REASONS)[C] : C;
const codeOf = <C extends ApiErrorMessageCode>(key: C) =>
  (Object.prototype.hasOwnProperty.call(API_ERROR_REASONS, key) ? API_ERROR_REASONS[key as ApiErrorReason] : key) as CodeOf<C>;

/**
 * The one body of a catalog error (ARCHITECTURE.md §4): `error` is the code, `message` the English sentence
 * filled with `params`, which a client uses to say the same in its own language. `params` is always there.
 * Given a variant (`API_ERROR_REASONS`), `error` is its code and `reason` the variant.
 */
export function apiError<C extends ApiErrorMessageCode>(key: C, ...[params, fields]: Args<C>) {
  const values: ApiErrorParams = params ?? {};
  const code = codeOf(key);
  return {
    error: code, ...((code as string) === key ? {} : { reason: key as string }),
    message: catalogMessage(key, values), params: values, ...(fields ? { fields } : {}),
  };
}

/** The body with its sentence also on the request field at fault. */
export const onField = <B extends { message: string }>(body: B, path: string) => ({ ...body, fields: [{ path, message: body.message }] });

/** A function replacement, so a value with `$` or `{{` stays as it is. */
const catalogMessage = (code: ApiErrorMessageCode, values: ApiErrorParams) =>
  API_ERROR_MESSAGES[code].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));

/**
 * An error body without the given secrets. Only what can carry outside text is cleaned (params, field
 * messages, a sentence of its own): the code never changes, even when a password is one of its words, and a
 * catalog sentence is filled again with the cleaned params.
 */
export function redactErrorBody(body: ApiErrorBody, secrets: string[]): ApiErrorBody {
  const clean = (text: string) => redactSecrets(text, secrets);
  const params = body.params && Object.fromEntries(Object.entries(body.params).map(([k, v]) => [k, typeof v === 'string' ? clean(v) : v]));
  return {
    error: body.error,
    ...(body.reason ? { reason: body.reason } : {}),
    message: params ? catalogMessage((body.reason ?? body.error) as ApiErrorMessageCode, params) : clean(body.message),
    ...(params ? { params } : {}),
    ...(body.fields ? { fields: body.fields.map((f) => ({ ...f, message: clean(f.message) })) } : {}),
  };
}

/**
 * The body of an error whose sentence says more than the catalog can: text of another system (identity
 * provider, directory) or a diagnosis of its own. No `params`, so a client shows the sentence as it is.
 */
export function plainError(code: ApiErrorCode, message: string, fields?: ApiErrorField[]): ApiErrorBody {
  return { error: code, message, ...(fields ? { fields } : {}) };
}

/** The one 403 of a missing permission; several are listed comma separated. */
export function forbidden(reply: FastifyReply, permission: Permission | Permission[], fields?: ApiErrorField[]) {
  return reply.status(403).send(apiError('forbidden', { permission: [permission].flat().join(', ') }, fields));
}
