import { modelStatus, routerUsesModel } from '@routerly/shared';
import type { EffectiveModel, ModelInstance, ModelTestCode, ModelTestResult, RouterConfig } from '@routerly/shared';
import { api } from '../api.js';

export type UnavailableReason = NonNullable<ModelInstance['unavailable']>;
/** Words for each reason a model is unavailable: the sync (removed, deprecated, kind) or a test (not_offered, kind). */
const UNAVAILABLE_TEXT: Record<UnavailableReason, string> = {
  removed: 'removed',
  deprecated: 'deprecated',
  not_offered: 'not offered by the provider',
  unsupported_kind: 'kind no router can use',
};

/** Availability state of a model as the CLI words it; which state it is comes from the shared `modelStatus`. */
export function modelStatusText(m: Parameters<typeof modelStatus>[0] & { unavailable?: UnavailableReason }): string {
  const status = modelStatus(m);
  if (status === 'orphan') return 'orphan (connection missing)';
  if (status === 'unavailable') return `unavailable (${UNAVAILABLE_TEXT[m.unavailable!]})`;
  return status === 'connection_disabled' ? 'connection disabled' : status;
}

/** Resolve a connection by id or label. Without `connections:read` the value is returned unchanged
 * (assumed to be an id); an unknown value throws. */
/** The one message for an unknown connection, shared by every command that takes an id or label. */
export const connectionNotFound = (idOrLabel: string): string =>
  `Connection "${idOrLabel}" not found. Run \`routerly connections list\` to see available connections.`;

export async function resolveConnection(idOrLabel: string): Promise<{ id: string; label?: string }> {
  let conns: { id: string; label?: string }[] | undefined;
  try { conns = await api<{ id: string; label?: string }[]>('GET', '/api/connections'); }
  catch { /* no connections:read — use the value as an id */ }
  if (!Array.isArray(conns)) return { id: idOrLabel };
  const match = conns.find(c => c.id === idOrLabel) ?? conns.find(c => c.label === idOrLabel);
  if (!match) throw new Error(connectionNotFound(idOrLabel));
  return match;
}

/** Models by id, with their connection state. Best-effort: without `model:read` the map is empty and no status is shown. */
export async function modelsById(): Promise<Map<string, EffectiveModel>> {
  try { return new Map((await api<EffectiveModel[]>('GET', '/api/models')).map(m => [m.id, m])); }
  catch { return new Map(); }
}

/** Names of the routers that use the model (directly or through a token). Best-effort: empty without router read access. */
export async function routersUsingModel(modelId: string): Promise<string[]> {
  try {
    return (await api<RouterConfig[]>('GET', '/api/routers')).filter(r => routerUsesModel(r, modelId)).map(r => r.name ?? r.id);
  } catch { return []; }
}

const TEST_TEXT: Record<ModelTestCode, string> = {
  model_not_offered: 'the provider does not serve this model',
  not_chat_model: 'not a chat model: no router can call it',
  requires_audio: 'audio model: it needs audio input or output',
  unsupported_parameter: 'the provider rejected a request parameter',
  auth_failed: 'the provider refused the credentials',
  rate_limited: 'rate limited by the provider (the model may exist)',
  unreachable: 'the provider could not be reached',
  not_testable: 'no test the gateway can run for this kind',
  upstream_error: 'the provider returned an error',
};

/** One line for a test result: the readable reason first, the raw upstream text only as secondary detail. */
export function describeTest(id: string, r: ModelTestResult): string {
  const kind = r.kind && r.kind !== 'chat' ? ` [${r.kind}]` : '';
  if (r.ok) return `${id}${kind}: ok (${r.latencyMs} ms)`;
  // A refused OAuth token names its connection (ROUT-935); the raw upstream text is then not repeated.
  const reason = r.connection ? `the OAuth token of connection "${r.connection}" is invalid or expired` : r.code ? TEST_TEXT[r.code] : 'unknown error';
  const detail = r.connection ? undefined : r.detail ?? r.error;
  return `${id}${kind}: ${r.code === 'not_testable' ? 'not testable' : 'failed'} — ${reason}${detail && r.code !== 'not_testable' ? ` (${detail})` : ''}`;
}
