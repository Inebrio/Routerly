import { API_ERROR_MESSAGES } from '@routerly/shared';
import type { ApiErrorField } from '@routerly/shared';
import i18n from '../i18n';

/** `model_not_selectable` in the operator's language: which models and why. The service sentence stays for scripts. */
function notSelectableText(fields: ApiErrorField[]): string {
  const models = [...new Map(fields.map(f => [f.modelId, f.status]))]
    .map(([id, status]) => `${id} (${i18n.t(`models.page.status.${status}`)})`)
    .join(', ');
  return i18n.t('apiErrors.model_not_selectable', { models });
}

/**
 * The one translation of an error answer of the service: `apiErrors.<code>` filled with its `params`.
 * `undefined` (show the service's own sentence) when the code is not in the catalog, when the answer has no
 * `params` (a route not converted to the catalog, whose sentence says more than the code) or when a value the
 * sentence names is missing (an older service).
 */
export function apiErrorText(body: unknown): string | undefined {
  const { error: code, params, fields } = (body ?? {}) as { error?: unknown; params?: unknown; fields?: unknown };
  if (typeof code !== 'string') return undefined;
  if (code === 'model_not_selectable') return Array.isArray(fields) ? notSelectableText(fields as ApiErrorField[]) : undefined;
  if (!Object.prototype.hasOwnProperty.call(API_ERROR_MESSAGES, code) || !params || typeof params !== 'object') return undefined;
  const template = API_ERROR_MESSAGES[code as keyof typeof API_ERROR_MESSAGES];
  const values = params as Record<string, unknown>;
  if ([...template.matchAll(/\{\{(\w+)\}\}/g)].some(m => !['string', 'number'].includes(typeof values[m[1]!]))) return undefined;
  const key = `apiErrors.${code}`;
  // `replace` keeps the params apart from i18next's own options.
  return i18n.exists(key) ? i18n.t(key, { replace: values }) : undefined;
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
 * The error a redirect of the service left on the address (`sso_error`, `sso_message`, `sso_params`), as an error
 * body. Without `sso_params` the code is translated only when the sentence is the catalog's own (or missing):
 * any other sentence says more than the code and is shown as it is.
 */
export function ssoRedirectBody(query: URLSearchParams): { error: string; message?: string; params?: object } {
  const error = query.get('sso_error') ?? '';
  const message = query.get('sso_message') ?? undefined;
  let params: object | undefined;
  try {
    const parsed: unknown = JSON.parse(query.get('sso_params') ?? 'null');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) params = parsed;
  } catch { /* not ours: as if absent */ }
  if (!params && Object.prototype.hasOwnProperty.call(API_ERROR_MESSAGES, error)
    && (!message || message === API_ERROR_MESSAGES[error as keyof typeof API_ERROR_MESSAGES])) params = {};
  return { error, ...(message ? { message } : {}), ...(params ? { params } : {}) };
}
