import type { FastifyReply } from 'fastify';
import { API_ERROR_MESSAGES } from '@routerly/shared';
import type { ApiErrorBody, ApiErrorCode, ApiErrorField, ApiErrorMessageCode, ApiErrorParams, ApiErrorPlaceholder, Permission } from '@routerly/shared';

type Args<C extends ApiErrorMessageCode> = [ApiErrorPlaceholder<C>] extends [never]
  ? [params?: Record<string, never>, fields?: ApiErrorField[]]
  : [params: Record<ApiErrorPlaceholder<C>, string | number>, fields?: ApiErrorField[]];

/**
 * The one body of a catalog error (ARCHITECTURE.md §4): `error` is the code, `message` the English sentence
 * filled with `params`, which a client uses to say the same in its own language. `params` is always there.
 */
export function apiError<C extends ApiErrorMessageCode>(code: C, ...[params, fields]: Args<C>) {
  const values: ApiErrorParams = params ?? {};
  // A function replacement, so a value with `$` or `{{` stays as it is.
  const message = API_ERROR_MESSAGES[code].replace(/\{\{(\w+)\}\}/g, (_, name: string) => String(values[name]));
  return { error: code, message, params: values, ...(fields ? { fields } : {}) };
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
