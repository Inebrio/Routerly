import { API_ERROR_MESSAGES, API_ERROR_REASONS, SSO_TEST_MESSAGES } from '@routerly/shared';
import type { ApiErrorField, SsoTestResult } from '@routerly/shared';
import i18n from '../i18n';
import type { ApiError } from '../api';

/** `model_not_selectable` in the operator's language: which models and why. The service sentence stays for scripts. */
function notSelectableText(fields: ApiErrorField[]): string {
  const models = [...new Map(fields.map(f => [f.modelId, f.status]))]
    .map(([id, status]) => `${id} (${i18n.t(`models.page.status.${status}`)})`)
    .join(', ');
  return i18n.t('apiErrors.model_not_selectable', { models });
}

const has = (o: object, key: string) => Object.prototype.hasOwnProperty.call(o, key);

/**
 * The sentence `name` of `templates` in the operator's language (`<namespace>.<name>`), filled with `params`.
 * `undefined` when there is no such sentence or a value it names is missing.
 */
function catalogText(templates: Record<string, string>, namespace: string, name: string, params: unknown): string | undefined {
  if (!has(templates, name) || !params || typeof params !== 'object') return undefined;
  const values = params as Record<string, unknown>;
  if ([...templates[name]!.matchAll(/\{\{(\w+)\}\}/g)].some(m => !['string', 'number'].includes(typeof values[m[1]!]))) return undefined;
  const key = `${namespace}.${name}`;
  // `replace` keeps the params apart from i18next's own options.
  return i18n.exists(key) ? i18n.t(key, { replace: values }) : undefined;
}

/**
 * The one translation of an error answer of the service: `apiErrors.<reason ?? code>` filled with its `params`.
 * `undefined` (show the service's own sentence) when the code is not in the catalog, when `reason` is not a
 * variant of that code, when the answer has no `params` (a route not converted to the catalog, whose sentence
 * says more than the code) or when a value the sentence names is missing (an older service).
 */
export function apiErrorText(body: unknown): string | undefined {
  const { error: code, reason, params, fields } = (body ?? {}) as { error?: unknown; reason?: unknown; params?: unknown; fields?: unknown };
  if (typeof code !== 'string') return undefined;
  if (code === 'model_not_selectable') return Array.isArray(fields) ? notSelectableText(fields as ApiErrorField[]) : undefined;
  // A variant is only ever said through `reason`, never as a code of its own.
  if (has(API_ERROR_REASONS, code)) return undefined;
  if (reason !== undefined && (typeof reason !== 'string' || !has(API_ERROR_REASONS, reason) || API_ERROR_REASONS[reason as keyof typeof API_ERROR_REASONS] !== code)) return undefined;
  return catalogText(API_ERROR_MESSAGES, 'apiErrors', reason ?? code, params);
}

/**
 * What a form shows for a refused save: the fields of a `validation_failed` one by one, otherwise the
 * sentence of the error, which `request()` of `api.ts` has already translated.
 */
export function formErrorText(error: unknown, fallback: string): string {
  const { code, fields, message } = (error ?? {}) as Partial<ApiError>;
  if (code === 'validation_failed' && fields?.length) return fields.map(f => `${f.path}: ${f.message}`).join('; ');
  return message || fallback;
}

/**
 * The outcome of «Test connection», just run or saved: a failure reads like any error answer, a success is
 * `access.testOutcome.<reason>`. Anything else (an outcome saved by an earlier version, a sentence of its own)
 * is the service's `message`.
 */
export function testOutcomeText({ ok, message, reason, ...rest }: SsoTestResult): string {
  const text = ok
    ? (reason ? catalogText(SSO_TEST_MESSAGES, 'access.testOutcome', reason, rest.params) : undefined)
    : apiErrorText({ ...rest, ...(reason ? { reason } : {}) });
  return text ?? message;
}

/** A refused single sign-on: the translation of the code, else the generic title with the service's sentence. */
export function ssoErrorText(body: unknown): string {
  const text = apiErrorText(body);
  if (text) return text;
  const detail = (body as { message?: unknown } | null | undefined)?.message;
  const failed = i18n.t('login.sso.failed');
  return typeof detail === 'string' && detail ? `${failed}: ${detail}` : failed;
}

/**
 * The error a redirect of the service left on the address (`sso_error`, `sso_reason`, `sso_message`, `sso_params`),
 * as an error body. Without `sso_params` the code is translated only when the sentence is the catalog's own (or
 * missing): any other sentence says more than the code and is shown as it is.
 */
export function ssoRedirectBody(query: URLSearchParams): { error: string; reason?: string; message?: string; params?: object } {
  const error = query.get('sso_error') ?? '';
  const reason = query.get('sso_reason') ?? undefined;
  const message = query.get('sso_message') ?? undefined;
  const sentence = reason ?? error;
  let params: object | undefined;
  try {
    const parsed: unknown = JSON.parse(query.get('sso_params') ?? 'null');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
  } catch { /* not ours: as if absent */ }
  if (!params && has(API_ERROR_MESSAGES, sentence)
    && (!message || message === API_ERROR_MESSAGES[sentence as keyof typeof API_ERROR_MESSAGES])) params = {};
  return { error, ...(reason ? { reason } : {}), ...(message ? { message } : {}), ...(params ? { params } : {}) };
}
