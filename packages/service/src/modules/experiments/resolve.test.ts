import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { ExperimentConfig, RouterConfig } from '@routerly/shared';

vi.mock('../config/loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn().mockResolvedValue(undefined),
  updateConfig: vi.fn(),
}));

import { resolveExperimentByToken, resolveExperimentRequest } from './resolve.js';
import { resetRotationState } from './rotation.js';
import { readConfig, updateConfig, writeConfig } from '../config/loader.js';
import { updateConfigVia } from '../../test-support/update-config.js';
import { resetLastTouch } from '../config/touch-last-used.js';

const mockReadConfig = vi.mocked(readConfig);
const mockWriteConfig = vi.mocked(writeConfig);

const routers: RouterConfig[] = [
  { id: 'proj-a', name: 'A', tokens: [], members: [], models: [] },
  { id: 'proj-b', name: 'B', tokens: [], members: [], models: [] },
];

function experiment(over: Partial<ExperimentConfig> = {}): ExperimentConfig {
  return {
    id: 'exp-1',
    name: 'Prompt A vs B',
    rotation: 'round-robin',
    variants: [
      { id: 'v-a', routerId: 'proj-a' },
      { id: 'v-b', routerId: 'proj-b' },
    ],
    tokens: [{ id: 'tok-1', token: 'sk-rt-exp', createdAt: '2026-08-01T00:00:00.000Z' }],
    createdAt: '2026-08-01T00:00:00.000Z',
    ...over,
  };
}

function stub(experiments: ExperimentConfig[], allRouters: RouterConfig[] = routers): void {
  mockReadConfig.mockImplementation(((key: string) =>
    Promise.resolve(key === 'experiments' ? experiments : allRouters)) as never);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetRotationState();
  resetLastTouch();
  vi.mocked(updateConfig).mockImplementation(updateConfigVia(readConfig as never, writeConfig as never) as never);
});

describe('resolveExperimentByToken', () => {
  it('finds the experiment owning the bearer', async () => {
    stub([experiment()]);
    const found = await resolveExperimentByToken('sk-rt-exp');
    expect(found?.experiment.id).toBe('exp-1');
    expect(found?.token.id).toBe('tok-1');
  });

  it('returns null for a token nobody owns', async () => {
    stub([experiment()]);
    expect(await resolveExperimentByToken('sk-rt-other')).toBeNull();
  });

  it('with a value held twice (hand-edited file) keeps the first holder and warns once, without the value', async () => {
    stub([experiment(), experiment({ id: 'exp-2', tokens: [{ id: 'tok-2', token: 'sk-rt-exp', createdAt: '2026-08-01T00:00:00.000Z' }] })]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect((await resolveExperimentByToken('sk-rt-exp'))?.experiment.id).toBe('exp-1');
    expect((await resolveExperimentByToken('sk-rt-exp'))?.experiment.id).toBe('exp-1');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain('experiment exp-1 token tok-1, experiment exp-2 token tok-2');
    expect(warn.mock.calls[0]![0]).not.toContain('sk-rt-exp');
    warn.mockRestore();
  });
});

describe('resolveExperimentRequest', () => {
  it('returns null for a token that belongs to no experiment', async () => {
    stub([experiment()]);
    expect(await resolveExperimentRequest('sk-rt-other', {})).toBeNull();
  });

  it('picks a variant and its router on a running experiment', async () => {
    stub([experiment()]);
    const res = await resolveExperimentRequest('sk-rt-exp', {});
    expect(res).toMatchObject({ status: 'ok' });
    if (res?.status !== 'ok') throw new Error('unreachable');
    expect(res.variant.id).toBe('v-a');
    expect(res.router.id).toBe('proj-a');
    expect(res.experiment.id).toBe('exp-1');
  });

  it('refuses an expired token', async () => {
    stub([experiment({ tokens: [{ id: 'tok-1', token: 'sk-rt-exp', createdAt: '2026-08-01T00:00:00.000Z', expiresAt: '2020-01-01T00:00:00.000Z' }] })]);
    expect(await resolveExperimentRequest('sk-rt-exp', {})).toMatchObject({ status: 'expired' });
  });

  it('reports misconfigured when no variant points at an existing router', async () => {
    stub([experiment()], []);
    expect(await resolveExperimentRequest('sk-rt-exp', {})).toMatchObject({ status: 'misconfigured' });
  });

  it('skips a variant whose router was deleted instead of failing the call', async () => {
    stub([experiment()], [routers[1]!]);
    const res = await resolveExperimentRequest('sk-rt-exp', {});
    if (res?.status !== 'ok') throw new Error('expected ok');
    expect(res.variant.id).toBe('v-b');
  });

  it('records lastUsedAt on the experiment token', async () => {
    stub([experiment()]);
    await resolveExperimentRequest('sk-rt-exp', {});
    await vi.waitFor(() => expect(mockWriteConfig).toHaveBeenCalled());
    const [key, value] = mockWriteConfig.mock.calls[0] as [string, ExperimentConfig[]];
    expect(key).toBe('experiments');
    expect(value[0]!.tokens[0]!.lastUsedAt).toBeTruthy();
  });

  it('never fails the request when the lastUsedAt write throws', async () => {
    stub([experiment()]);
    mockWriteConfig.mockRejectedValueOnce(new Error('disk full'));
    const res = await resolveExperimentRequest('sk-rt-exp', {});
    expect(res).toMatchObject({ status: 'ok' });
  });
});
