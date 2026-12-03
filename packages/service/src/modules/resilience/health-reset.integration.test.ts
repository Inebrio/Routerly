import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ModelConfig, UsageRecord } from '@routerly/shared';

// ROUT-582 AC2: il reset azzera anche la health, provato end to end senza mock di
// readUsageRecords: record veri su usage.ndjson (temp dir) -> readConfig/usageNdjson reali ->
// healthPolicy reale -> POST reset (handler reale) -> healthPolicy di nuovo.
// Solo CONFIG_PATHS.usage e' rediretto; logAudit e' muto.
const pathState = vi.hoisted(() => ({ paths: {} as Record<string, string> }));
vi.mock('../../lib/paths.js', async () => {
  const actual = await vi.importActual<typeof import('../../lib/paths.js')>('../../lib/paths.js');
  pathState.paths = { ...actual.CONFIG_PATHS };
  return { ...actual, CONFIG_PATHS: pathState.paths };
});
vi.mock('../audit/logger.js', () => ({ logAudit: vi.fn().mockResolvedValue(undefined) }));

const { appendUsageRecordsNdjson } = await import('../config/usageNdjson.js');
const { healthPolicy } = await import('../routing/policies/health.js');
const { resetResilienceHandler } = await import('./routes.js');
const { setResilienceStore } = await import('./index.js');
const { InMemoryResilienceStore } = await import('./store.js');
const { _clearHealthReset } = await import('./health-reset.js');

const model = {
  id: 'm1', name: 'm1', provider: 'openai', endpoint: 'https://api.openai.com/v1',
  cost: { inputPerMillion: 1, outputPerMillion: 3 },
} as ModelConfig;

const timeouts = (): UsageRecord[] =>
  Array.from({ length: 8 }, (_, i) => ({
    id: `t${i}`, timestamp: new Date(Date.now() - (2 + i * 0.1) * 60_000).toISOString(),
    routerId: 'p1', modelId: 'm1', inputTokens: 0, outputTokens: 0, cost: 0, latencyMs: 2000,
    outcome: 'timeout', callType: 'completion',
  }) as UsageRecord);

const input = { request: { model: 'auto', messages: [] }, candidates: [{ model }] } as never;

function reply() {
  const r = { code: 200, body: undefined as unknown, status(c: number) { r.code = c; return r; }, send(b: unknown) { r.body = b; return r; } };
  return r;
}

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'health-reset-'));
  pathState.paths.usage = join(dir, 'usage.ndjson');
  setResilienceStore(new InMemoryResilienceStore());
});
afterEach(async () => {
  _clearHealthReset();
  await rm(dir, { recursive: true, force: true });
});

describe('resilience reset + policy health (usage reale)', () => {
  it('esclude il modello dopo i timeout e lo riabilita dopo POST /api/resilience/reset', async () => {
    await appendUsageRecordsNdjson(timeouts());
    expect((await healthPolicy(input)).excludes).toEqual(['m1']);

    await new Promise(r => setTimeout(r, 5));
    const rep = reply();
    await resetResilienceHandler({ method: 'POST', url: '/api/resilience/reset', body: {}, dashUser: { id: 'u', email: 'u@x', permissions: ['resilience:manage'] } }, rep);
    expect(rep.body).toEqual({ ok: true });

    const after = await healthPolicy(input);
    expect(after.excludes).toBeUndefined();
    expect(after.routing[0]!.point).toBe(1);
  });

  it('il reset di un altro provider non riabilita il modello', async () => {
    await appendUsageRecordsNdjson(timeouts());
    await new Promise(r => setTimeout(r, 5));
    await resetResilienceHandler({ method: 'POST', url: '/x', body: { level: 'provider', id: 'anthropic' }, dashUser: { id: 'u', email: 'u@x', permissions: ['resilience:manage'] } }, reply());
    expect((await healthPolicy(input)).excludes).toEqual(['m1']);
  });
});
