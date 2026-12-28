import type { FastifyReply } from 'fastify';
import { API_ERROR_MESSAGES } from '@routerly/shared';
import type { ApiErrorBody, ApiErrorCode, ApiErrorField, ApiErrorMessageCode, ApiErrorParams, ApiErrorPlaceholder, Permission } from '@routerly/shared';
import { redactSecrets } from './redact-secrets.js';

type Args<C extends ApiErrorMessageCode> = [ApiErrorPlaceholder<C>] extends [never]
  ? [params?: Record<string, never>, fields?: ApiErrorField[]]
  : [params: Record<ApiErrorPlaceholder<C>, string | number>, fields?: ApiErrorField[]];

/**
 * The one body of a catalog error (ARCHITECTURE.md §4): `error` is the code, `message` the English sentence
 * filled with `params`, which a client uses to say the same in its own language. `params` is always there.
 */
export function apiError<C extends ApiErrorMessageCode>(code: C, ...[params, fields]: Args<C>) {
  const values: ApiErrorParams = params ?? {};
  return { error: code, message: catalogMessage(code, values), params: values, ...(fields ? { fields } : {}) };
}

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
    message: params ? catalogMessage(body.error as ApiErrorMessageCode, params) : clean(body.message),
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
