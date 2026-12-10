/** The management API calls of the cache bench. Only existing endpoints; tokens never end up in an error. */

export class ApiError extends Error {
  constructor(method, path, status, body) {
    const detail = typeof body === 'object' && body ? (body.message ?? JSON.stringify(body.error ?? body)) : String(body);
    super(`${method} ${path.split('?')[0]} -> ${status}: ${detail}`.slice(0, 500));
    this.status = status;
    this.body = body;
  }
}

export function createApi(baseUrl, token) {
  const base = baseUrl.replace(/\/+$/, '');
  return async (method, path, body) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    let parsed = text;
    try { parsed = text ? JSON.parse(text) : undefined; } catch { /* not JSON: keep the text */ }
    if (!res.ok) throw new ApiError(method, path, res.status, parsed);
    return parsed;
  };
}

/**
 * Finds a model of the instance by its id, its `connection/model` name or its upstream name. A name that
 * several connections carry is refused: the bench never picks one on its own.
 */
export function findModel(models, wanted) {
  const exact = models.find((m) => m.id === wanted);
  if (exact) return exact;
  const named = models.filter((m) => m.upstreamModelId === wanted || m.name === wanted);
  if (named.length === 1) return named[0];
  if (named.length > 1) throw new Error(`model "${wanted}" is on ${named.length} connections: pass one of their ids (${named.map((m) => m.id).join(', ')})`);
  throw new Error(`model "${wanted}" is not a model of this instance`);
}

/** Every usage record of a router since `from`. */
export async function usageRecords(api, routerId, from) {
  const records = [];
  for (let page = 1; ; page++) {
    const query = new URLSearchParams({ routerId, period: 'custom', from, page: String(page), pageSize: '200' });
    const body = await api('GET', `/api/usage?${query}`);
    records.push(...body.records);
    if (page >= body.pagination.totalPages) return records.reverse();
  }
}

/**
 * Waits until the instance has written the records of the calls the client made (they follow the answer):
 * `wanted` picks those of interest among the records of the router.
 */
export async function waitForUsage(api, routerId, from, wanted, atLeast, { timeoutMs = 10_000, everyMs = 250 } = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const records = await usageRecords(api, routerId, from);
    const answered = wanted(records).filter((r) => !r.callType || r.callType === 'completion').length;
    if (answered >= atLeast || Date.now() > deadline) return records;
    await new Promise((r) => setTimeout(r, everyMs));
  }
}

/**
 * Temporary provider for --dry-run: connections pointing at the provider mocks, three Claude models and one
 * non-Claude model. `created` collects what to delete afterwards.
 */
export async function createMockModels(api, mockUrl, runId, created) {
  const connection = async (providerId, label, apiKey, endpoint) => {
    const body = await api('POST', '/api/connections', { providerId, label: `${label}-${runId}`, credentials: { apiKey }, endpoint, enabled: true, catalogSync: false });
    created.connections.push(body.id);
    return body.id;
  };
  const instance = async (connectionId, upstreamModelId, inputPerMillion, outputPerMillion, capabilities) => {
    const body = await api('POST', '/api/instances', {
      connectionId, upstreamModelId, contextWindow: 200_000, ...(capabilities ? { capabilities } : {}),
      cost: { inputPerMillion, outputPerMillion, cachePerMillion: inputPerMillion * 0.1, cacheWritePerMillion: inputPerMillion * 1.25 },
    });
    created.instances.push(body.id);
    return body.id;
  };
  const claude = await connection('anthropic', 'cache-bench-claude', 'mock-cache-ok', mockUrl);
  const other = await connection('ollama-cloud', 'cache-bench-other', 'mock-ok', `${mockUrl}/v1`);
  // Declared, so the call-settings rung has a setting the models accept.
  const effort = { reasoningEffort: true };
  return {
    a: await instance(claude, 'claude-sonnet-4-5', 3, 15, effort),
    b: await instance(claude, 'claude-haiku-4-5', 1, 5, effort),
    c: await instance(claude, 'claude-3-haiku-20240307', 0.25, 1.25, effort),
    gemma: await instance(other, 'gemma3:27b', 0.1, 0.2),
  };
}

/** Deletes one router of the bench now; what fails stays in `created` for the final cleanup. */
export async function deleteRouter(api, created, id) {
  await api('DELETE', `/api/routers/${id}`).then(() => { created.routers.splice(created.routers.indexOf(id), 1); }, () => {});
}

/** Deletes what the bench created, routers first. Returns what could not be deleted. */
export async function cleanup(api, created) {
  const left = [];
  for (const [kind, ids] of [['routers', created.routers], ['instances', created.instances], ['connections', created.connections]]) {
    for (const id of ids.splice(0)) {
      await api('DELETE', `/api/${kind}/${id}`).catch((e) => left.push(`${kind}/${id}: ${e.message}`));
    }
  }
  return left;
}
