import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('./loader.js', () => ({
  readConfig: vi.fn(),
  writeConfig: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
  writeFile: vi.fn().mockResolvedValue(undefined),
  rename: vi.fn().mockResolvedValue(undefined),
  unlink: vi.fn().mockResolvedValue(undefined),
  access: vi.fn(),
  chmod: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('../../lib/paths.js', () => ({
  CONFIG_PATHS: {
    config: '/test/config',
    routers: '/test/config/routers.json',
    usage: '/test/data/usage.ndjson',
    usageLegacyJson: '/test/data/usage.json',
  },
}));

vi.mock('./usageNdjson.js', () => ({ rewriteUsageRecords: vi.fn() }));

import {
  migrateProjectConfigs,
  migrateSettings,
  migrateRouterStorage,
  migrateRolePermissions,
  migrateUsageRouterId,
  migrateNotificationChannelScope,
  migrateUsageToNdjson,
  migrateOrchestratorCandidateOrder,
  migratePassthroughPseudoModel,
  migrateUserRouterIds,
  migrateMemberOrigin,
} from './migrate.js';
import { PASSTHROUGH_MODEL_ID } from '@routerly/shared';
import { readConfig, writeConfig } from './loader.js';
import { CONFIG_PATHS } from '../../lib/paths.js';
import { rewriteUsageRecords } from './usageNdjson.js';
import { readFile, writeFile, rename, unlink, access, chmod } from 'node:fs/promises';

const mockReadConfig = vi.mocked(readConfig);
const mockWriteConfig = vi.mocked(writeConfig);
const mockReadFile = vi.mocked(readFile);
const mockWriteFile = vi.mocked(writeFile);
const mockRename = vi.mocked(rename);
const mockUnlink = vi.mocked(unlink);
const mockAccess = vi.mocked(access);

function enoent(): NodeJS.ErrnoException {
  const err = new Error('not found') as NodeJS.ErrnoException;
  err.code = 'ENOENT';
  return err;
}

afterEach(() => vi.clearAllMocks());

// ─── migrateGuardrailAction ────────────────────────────────────────────────────

describe('migrateProjectConfigs — guardrail action mapping', () => {
  it('action=block → rule gets block:true', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].block).toBe(true);
    expect(saved.guardrails.rules[0].log).toBeUndefined();
    expect(saved.guardrails.action).toBeUndefined();
  });

  it('action=log → rule gets log:true', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'log',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].log).toBe(true);
    expect(saved.guardrails.rules[0].block).toBeUndefined();
  });

  it('action=warn → rule gets log:true (warn maps to log)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'warn',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].log).toBe(true);
  });

  it('action=flag → rule gets log:true (flag maps to log)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'flag',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].log).toBe(true);
  });

  it('unknown action → rule gets neither block nor log', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'unknown_action',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].block).toBeUndefined();
    expect(saved.guardrails.rules[0].log).toBeUndefined();
  });
});

// ─── per-rule action override takes precedence over global ─────────────────────

describe('migrateProjectConfigs — per-rule override', () => {
  it('rule already has block=true → global action does NOT overwrite it', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'log',
          rules: [
            { type: 'regex', target: 'request', config: { patterns: ['x'] }, block: true },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    // rule already had block:true → not overwritten with log
    expect(saved.guardrails.rules[0].block).toBe(true);
    expect(saved.guardrails.rules[0].log).toBeUndefined();
  });

  it('rule already has log=true → global block action does NOT overwrite it', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          rules: [
            { type: 'regex', target: 'request', config: { patterns: ['x'] }, log: true },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].log).toBe(true);
    expect(saved.guardrails.rules[0].block).toBeUndefined();
  });
});

// ─── fallbackMessage → per-rule blockMessage ──────────────────────────────────

describe('migrateProjectConfigs — fallbackMessage → blockMessage', () => {
  it('fallbackMessage is copied to blockMessage on blocking rules', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          fallbackMessage: 'Blocked by policy',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].blockMessage).toBe('Blocked by policy');
  });

  it('fallbackMessage is NOT copied when rule has no block:true (log-only rule)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'log',
          fallbackMessage: 'Should not copy',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    // log-only rule: block is not set, so fallbackMessage must not be copied
    expect(saved.guardrails.rules[0].blockMessage).toBeUndefined();
  });

  it('fallbackMessage is NOT copied when rule already has a blockMessage', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          fallbackMessage: 'Global fallback',
          rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] }, blockMessage: 'Existing message' }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules[0].blockMessage).toBe('Existing message');
  });

  it('top-level action and fallbackMessage are removed from result', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          fallbackMessage: 'x',
          rules: [],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.action).toBeUndefined();
    expect(saved.guardrails.fallbackMessage).toBeUndefined();
  });

  it('detectInjection is preserved through migration', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          action: 'block',
          detectInjection: true,
          rules: [],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.detectInjection).toBe(true);
  });
});

// ─── already-migrated guardrails (no-op) ──────────────────────────────────────

describe('migrateProjectConfigs — no-op when already migrated', () => {
  it('does NOT call writeConfig when guardrails are already new-shape (no action/fallbackMessage)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: {
          rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['x'] } }],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('handles guardrails with no rules field (rules ?? [] path)', async () => {
    // rules is undefined → (legacy.rules ?? []) evaluates to [] (true branch of ??)
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        guardrails: { action: 'block' }, // no rules field
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.guardrails.rules).toEqual([]);
  });

  it('does NOT call writeConfig when project has no guardrails or pii', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Test', models: [], tokens: [], members: [] },
    ] as any);

    await migrateProjectConfigs();

    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('returns count=0 when nothing was migrated', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Test', models: [], tokens: [], members: [] },
    ] as any);

    const count = await migrateProjectConfigs();
    expect(count).toBe(0);
  });
});

// ─── PII flat → policies migration ────────────────────────────────────────────

describe('migrateProjectConfigs — PII flat to policies', () => {
  it('scrubInput=true only → target=request', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true, entities: ['EMAIL'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].target).toBe('request');
    expect(saved.pii.policies[0].entities).toEqual(['EMAIL']);
    expect(saved.pii.scrubInput).toBeUndefined();
  });

  it('scrubOutput=true only → target=response', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubOutput: true, entities: ['PHONE'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].target).toBe('response');
  });

  it('scrubInput=true AND scrubOutput=true → target=both', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true, scrubOutput: true },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].target).toBe('both');
  });

  it('scrubInput=false scrubOutput=false → enabled=false (PII was off; must not silently activate request scrub)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: false, scrubOutput: false, entities: ['EMAIL'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].enabled).toBe(false);
  });

  it('scrubInput=true scrubOutput=false → target=request, enabled NOT set (active policy)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true, scrubOutput: false, entities: ['EMAIL'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].target).toBe('request');
    expect(saved.pii.policies[0].enabled).toBeUndefined();
  });

  it('customPatterns are included in the synthesized policy', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true, customPatterns: ['tok-[a-z]+'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].customPatterns).toEqual(['tok-[a-z]+']);
  });

  it('no entities/customPatterns → synthesized policy has no entities/customPatterns fields', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    const policy = saved.pii.policies[0];
    expect(policy.entities).toBeUndefined();
    expect(policy.customPatterns).toBeUndefined();
    expect(policy.target).toBe('request');
  });
});

// ─── PII legacy policies[] with scrubInput/scrubOutput on entries ──────────────

describe('migrateProjectConfigs — legacy policies[] with per-policy scrubInput/scrubOutput', () => {
  it('migrates policy-level scrubInput/scrubOutput to target', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: {
          policies: [
            { name: 'emails', scrubInput: true, scrubOutput: false, entities: ['EMAIL'] },
            { name: 'both', scrubInput: true, scrubOutput: true, entities: ['PHONE'] },
            { name: 'out', scrubInput: false, scrubOutput: true, entities: ['SSN'] },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].target).toBe('request');
    expect(saved.pii.policies[0].scrubInput).toBeUndefined();
    expect(saved.pii.policies[1].target).toBe('both');
    expect(saved.pii.policies[2].target).toBe('response');
  });

  it('policy-level scrubInput=false scrubOutput=false → enabled=false (must not silently activate request scrub)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: {
          policies: [
            { name: 'p1', scrubInput: false, scrubOutput: false, entities: ['EMAIL'] },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].enabled).toBe(false);
  });

  it('policy has target AND scrubInput → target kept, scrubInput removed (line 108 false branch)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: {
          policies: [
            { name: 'redundant', target: 'both', scrubInput: true, entities: ['EMAIL'] },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    // target was already defined → kept; scrubInput removed
    expect(saved.pii.policies[0].target).toBe('both');
    expect(saved.pii.policies[0].scrubInput).toBeUndefined();
  });

  it('policy already has target and no scrubInput/scrubOutput → no migration', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: {
          policies: [
            { name: 'clean', target: 'both', entities: ['EMAIL'] },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    // Already migrated — no write
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('flat pii with non-empty policies[] uses those policies (migrated per-item), not flat synthesis', async () => {
    // Has both top-level scrubInput AND policies[] — policies takes precedence in this branch
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: {
          scrubInput: true,
          policies: [
            { name: 'custom', scrubInput: true, entities: ['CREDIT_CARD'] },
          ],
        },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    // policies[] took precedence over flat synthesis
    expect(saved.pii.policies).toHaveLength(1);
    expect(saved.pii.policies[0].name).toBe('custom');
    expect(saved.pii.policies[0].target).toBe('request');
    expect(saved.pii.scrubInput).toBeUndefined();
  });
});

// ─── outputBufferSize carry-over ───────────────────────────────────────────────

describe('migrateProjectConfigs — outputBufferSize carry-over', () => {
  it('is not part of flat PII synthesis (no outputBufferSize at old top level)', async () => {
    // Old flat PII had no outputBufferSize — synthesized policy has none either
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Test', models: [], tokens: [], members: [],
        pii: { scrubInput: true, entities: ['EMAIL'] },
      },
    ] as any);

    await migrateProjectConfigs();

    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.pii.policies[0].outputBufferSize).toBeUndefined();
  });
});

// ─── multi-project loop + count ───────────────────────────────────────────────

describe('migrateProjectConfigs — multi-project loop', () => {
  it('migrates multiple projects and returns the number of changed ones', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Alpha', models: [], tokens: [], members: [],
        guardrails: { action: 'block', rules: [{ type: 'regex', target: 'request', config: { patterns: ['x'] } }] },
      },
      {
        id: 'p2', name: 'Beta', models: [], tokens: [], members: [],
        // already migrated — no action
        guardrails: { rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['y'] } }] },
      },
      {
        id: 'p3', name: 'Gamma', models: [], tokens: [], members: [],
        pii: { scrubOutput: true },
      },
    ] as any);

    const count = await migrateProjectConfigs();

    // p1 and p3 changed; p2 was already new-shape
    expect(count).toBe(2);
    expect(mockWriteConfig).toHaveBeenCalledTimes(1);
  });

  it('writeConfig is NOT called when zero projects need migration', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Test', models: [], tokens: [], members: [] },
      { id: 'p2', name: 'Test2', models: [], tokens: [], members: [] },
    ] as any);

    const count = await migrateProjectConfigs();
    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('writeConfig is called with the full updated projects array', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Alpha', models: [], tokens: [], members: [],
        guardrails: { action: 'log', rules: [] },
      },
    ] as any);

    await migrateProjectConfigs();

    expect(mockWriteConfig).toHaveBeenCalledWith('routers', expect.any(Array));
    const saved = mockWriteConfig.mock.calls[0]![1] as any[];
    expect(saved).toHaveLength(1);
    expect(saved[0].id).toBe('p1');
  });
});

// ─── migrateSettings ───────────────────────────────────────────────────────────

describe('migrateSettings', () => {
  it('drops a removed key and writes settings back', async () => {
    mockReadConfig.mockResolvedValue({ port: 3000, host: '0.0.0.0', defaultTimeoutMs: 30000 } as any);

    const dropped = await migrateSettings();

    expect(dropped).toEqual(['defaultTimeoutMs']);
    expect(mockWriteConfig).toHaveBeenCalledWith('settings', { port: 3000, host: '0.0.0.0' });
  });

  it('writeConfig is NOT called when no removed key is stored', async () => {
    mockReadConfig.mockResolvedValue({ port: 3000, host: '0.0.0.0' } as any);

    const dropped = await migrateSettings();

    expect(dropped).toEqual([]);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

// ─── migrateRouterStorage (RTR-01: projects.json → routers.json) ─────────────

describe('migrateRouterStorage', () => {
  it('EC1: routers.json already exists → no-op, legacy file never read', async () => {
    mockReadFile.mockResolvedValueOnce('[]');

    const result = await migrateRouterStorage();

    expect(result).toBeUndefined();
    expect(mockReadFile).toHaveBeenCalledTimes(1);
    expect(mockReadFile).toHaveBeenCalledWith(CONFIG_PATHS.routers, 'utf-8');
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('AC2: neither file exists (fresh install) → no-op, no write', async () => {
    mockReadFile.mockRejectedValueOnce(enoent()).mockRejectedValueOnce(enoent());

    const result = await migrateRouterStorage();

    expect(result).toBeUndefined();
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('AC1/AC7: projects.json present with entities → migrated to routers.json unchanged, count returned', async () => {
    const legacy = [
      { id: 'p1', name: 'Alpha', models: [], tokens: [{ id: 't1' }], members: [{ userId: 'u1' }] },
      { id: 'p2', name: 'Beta', models: [], tokens: [], members: [] },
    ];
    mockReadFile.mockRejectedValueOnce(enoent()).mockResolvedValueOnce(JSON.stringify(legacy));

    const result = await migrateRouterStorage();

    expect(result).toBe(2);
    expect(mockWriteConfig).toHaveBeenCalledWith('routers', legacy);
  });

  it('EC2: projects.json present but empty array → migrates cleanly, count=0, no error', async () => {
    mockReadFile.mockRejectedValueOnce(enoent()).mockResolvedValueOnce('[]');

    const result = await migrateRouterStorage();

    expect(result).toBe(0);
    expect(mockWriteConfig).toHaveBeenCalledWith('routers', []);
  });

  it('EC3: projects.json present but not valid JSON → throws, no write', async () => {
    mockReadFile.mockRejectedValueOnce(enoent()).mockResolvedValueOnce('{not json');

    await expect(migrateRouterStorage()).rejects.toThrow(/not valid JSON/);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('EC3: projects.json present but not an array → throws, no write', async () => {
    mockReadFile.mockRejectedValueOnce(enoent()).mockResolvedValueOnce('{"id":"p1"}');

    await expect(migrateRouterStorage()).rejects.toThrow(/expected an array/);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('a non-ENOENT read error on routers.json propagates', async () => {
    mockReadFile.mockRejectedValueOnce(new Error('EACCES: permission denied'));

    await expect(migrateRouterStorage()).rejects.toThrow('EACCES');
  });
});

// ─── migrateRolePermissions (RTR-01: project:read/write → router:read/write) ─

describe('migrateRolePermissions', () => {
  it('rewrites project:read/project:write on a custom role, writes back', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'r1', name: 'Custom', permissions: ['project:read', 'project:write', 'model:read'] },
      { id: 'r2', name: 'Untouched', permissions: ['model:read'] },
    ] as any);

    const count = await migrateRolePermissions();

    expect(count).toBe(1);
    const saved = (mockWriteConfig.mock.calls[0]![1] as any[]);
    expect(saved[0].permissions).toEqual(['router:read', 'router:write', 'model:read']);
    expect(saved[1].permissions).toEqual(['model:read']);
  });

  it('EC1: no legacy permission strings present → no write, count=0', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'r1', name: 'Already migrated', permissions: ['router:read', 'router:write'] },
    ] as any);

    const count = await migrateRolePermissions();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

// ─── migrateUsageRouterId (RTR-01: projectId → routerId) ──────────────────────

describe('migrateUsageRouterId', () => {
  // The rewrite itself is tested on a real file in usageNdjson.test.ts; here the
  // migration's select/edit are applied to fixture records the way the rewrite does.
  function runOver(records: any[]) {
    const kept: any[] = [];
    vi.mocked(rewriteUsageRecords).mockImplementation(async (select, edit) => {
      let changed = 0;
      for (const r of records) {
        if (!select(r)) { kept.push(r); continue; }
        const next = edit(r);
        if (next) kept.push(next);
        changed++;
      }
      return changed;
    });
    return kept;
  }

  it('renames projectId to routerId on every record it selects', async () => {
    const kept = runOver([
      { projectId: 'p1', modelId: 'm1', tokensIn: 10 },
      { projectId: 'p2', modelId: 'm2', tokensIn: 20 },
    ]);

    const count = await migrateUsageRouterId();

    expect(count).toBe(2);
    expect(kept[0]).toEqual({ modelId: 'm1', tokensIn: 10, routerId: 'p1' });
    expect(kept[0].projectId).toBeUndefined();
  });

  it('EC1: no record carries projectId → nothing selected, count 0', async () => {
    runOver([{ routerId: 'r1', modelId: 'm1', tokensIn: 10 }]);

    expect(await migrateUsageRouterId()).toBe(0);
  });

  it('EC2: empty usage → count 0, no file touched beyond the rewrite call', async () => {
    runOver([]);

    expect(await migrateUsageRouterId()).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

// ─── migratePassthroughPseudoModel (PR-D: pinned pass-through entry) ─────────

describe('migratePassthroughPseudoModel', () => {
  it('EC2: prepends the sentinel to a pre-existing empty-list passthrough router, writes back', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Legacy passthrough', kind: 'passthrough', models: [] },
    ] as any);

    const count = await migratePassthroughPseudoModel();

    expect(count).toBe(1);
    const saved = (mockWriteConfig.mock.calls[0]![1] as any[]);
    expect(saved[0].models).toEqual([{ modelId: PASSTHROUGH_MODEL_ID }]);
  });

  it('is idempotent: a second run on the same (now-migrated) data is a no-op', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Migrated', kind: 'passthrough', models: [{ modelId: PASSTHROUGH_MODEL_ID }] },
    ] as any);

    const count = await migratePassthroughPseudoModel();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('leaves non-passthrough routers untouched', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'r1', name: 'Plain router', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] },
      { id: 'r2', name: 'No kind (implicit router)', models: [{ modelId: 'openai/gpt-4o' }] },
    ] as any);

    const count = await migratePassthroughPseudoModel();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('a passthrough router that already has the sentinel plus real models is untouched', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'p1', name: 'Mixed', kind: 'passthrough',
        models: [{ modelId: PASSTHROUGH_MODEL_ID }, { modelId: 'openai/gpt-4o' }],
      },
    ] as any);

    const count = await migratePassthroughPseudoModel();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('mixed batch: only legacy empty-list passthrough routers are changed and written', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'p1', name: 'Legacy', kind: 'passthrough', models: [] },
      { id: 'p2', name: 'Already migrated', kind: 'passthrough', models: [{ modelId: PASSTHROUGH_MODEL_ID }] },
      { id: 'r1', name: 'Plain', kind: 'router', models: [{ modelId: 'openai/gpt-4o' }] },
    ] as any);

    const count = await migratePassthroughPseudoModel();

    expect(count).toBe(1);
    const saved = (mockWriteConfig.mock.calls[0]![1] as any[]);
    expect(saved[0].models).toEqual([{ modelId: PASSTHROUGH_MODEL_ID }]);
    expect(saved[1].models).toEqual([{ modelId: PASSTHROUGH_MODEL_ID }]);
    expect(saved[2].models).toEqual([{ modelId: 'openai/gpt-4o' }]);
  });
});

// ─── migrateNotificationChannelScope (RTR-01: projectIds → routerIds) ────────

describe('migrateNotificationChannelScope', () => {
  it('renames projectIds to routerIds on channels that have it, writes settings back', async () => {
    mockReadConfig.mockResolvedValue({
      notifications: {
        channels: [
          { id: 'c1', type: 'slack', projectIds: ['p1', 'p2'] },
          { id: 'c2', type: 'email' },
        ],
      },
    } as any);

    const count = await migrateNotificationChannelScope();

    expect(count).toBe(1);
    const saved = mockWriteConfig.mock.calls[0]![1] as any;
    expect(saved.notifications.channels[0].routerIds).toEqual(['p1', 'p2']);
    expect(saved.notifications.channels[0].projectIds).toBeUndefined();
    expect(saved.notifications.channels[1].routerIds).toBeUndefined();
  });

  it('EC1: no channel has projectIds → no-op, no write', async () => {
    mockReadConfig.mockResolvedValue({
      notifications: { channels: [{ id: 'c1', type: 'email' }] },
    } as any);

    const count = await migrateNotificationChannelScope();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('EC2: no channels configured at all → no-op, no write', async () => {
    mockReadConfig.mockResolvedValue({ notifications: {} } as any);

    const count = await migrateNotificationChannelScope();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

// ─── migrateUsageToNdjson (RTR-06) ─────────────────────────────────────────────

describe('migrateUsageToNdjson', () => {
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });

  it('is a no-op when usage.ndjson is already present (EC4)', async () => {
    mockAccess.mockResolvedValue(undefined as any);

    const result = await migrateUsageToNdjson();

    expect(result).toBe(0);
    expect(mockReadFile).not.toHaveBeenCalled();
    expect(mockRename).not.toHaveBeenCalled();
  });

  it('writes the migrated usage.ndjson with mode 600', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockResolvedValueOnce('[]').mockResolvedValue('');

    await migrateUsageToNdjson();

    expect(mockWriteFile).toHaveBeenCalledWith(expect.stringContaining('.migrate-tmp'), '', expect.objectContaining({ mode: 0o600 }));
  });

  it('restricts the retired usage.json.migrated to mode 600', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockResolvedValueOnce('[]').mockResolvedValue('');

    await migrateUsageToNdjson();

    expect(vi.mocked(chmod)).toHaveBeenCalledWith('/test/data/usage.json.migrated', 0o600);
  });

  it('returns 0 when there is no legacy usage.json (fresh install)', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockRejectedValue(enoent());

    const result = await migrateUsageToNdjson();

    expect(result).toBe(0);
    expect(mockWriteFile).not.toHaveBeenCalled();
  });

  it('migrates an empty legacy file to zero records (EC1)', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockImplementation(((p: string) => {
      if (p === '/test/data/usage.json') return Promise.resolve('');
      if (String(p).endsWith('.migrate-tmp')) return Promise.resolve('');
      return Promise.reject(new Error(`unexpected readFile path ${p}`));
    }) as any);

    const result = await migrateUsageToNdjson();

    expect(result).toBe(0);
    expect(mockRename).toHaveBeenCalledWith(expect.stringContaining('.migrate-tmp'), '/test/data/usage.ndjson');
    expect(mockRename).toHaveBeenCalledWith('/test/data/usage.json', '/test/data/usage.json.migrated');
  });

  it('throws on a corrupted legacy file instead of silently discarding data (EC2)', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockImplementation(((p: string) => {
      if (p === '/test/data/usage.json') return Promise.resolve('{not valid json');
      return Promise.reject(new Error(`unexpected readFile path ${p}`));
    }) as any);

    await expect(migrateUsageToNdjson()).rejects.toThrow();
    expect(mockRename).not.toHaveBeenCalled();
  });

  it('throws when the legacy file is valid JSON but not an array', async () => {
    mockAccess.mockRejectedValue(enoent());
    mockReadFile.mockImplementation(((p: string) => {
      if (p === '/test/data/usage.json') return Promise.resolve('{"not":"an array"}');
      return Promise.reject(new Error(`unexpected readFile path ${p}`));
    }) as any);

    await expect(migrateUsageToNdjson()).rejects.toThrow('expected a JSON array');
  });

  it('migrates a realistic multi-record fixture with a verified round-trip count (AC5)', async () => {
    mockAccess.mockRejectedValue(enoent());
    const records = Array.from({ length: 250 }, (_, i) => ({
      id: `u${i}`,
      projectId: 'p1',
      timestamp: new Date(Date.now() - i * 1000).toISOString(),
      cost: i * 0.01,
    }));
    const legacyJson = JSON.stringify(records);
    let writtenTmpContent = '';
    mockReadFile.mockImplementation(((p: string) => {
      if (p === '/test/data/usage.json') return Promise.resolve(legacyJson);
      if (String(p).endsWith('.migrate-tmp')) return Promise.resolve(writtenTmpContent);
      return Promise.reject(new Error(`unexpected readFile path ${p}`));
    }) as any);
    mockWriteFile.mockImplementation(((p: string, content: string) => {
      if (String(p).endsWith('.migrate-tmp')) writtenTmpContent = content;
      return Promise.resolve(undefined);
    }) as any);

    const result = await migrateUsageToNdjson();

    expect(result).toBe(250);
    const lines = writtenTmpContent.split('\n').filter((l) => l.length > 0);
    expect(lines).toHaveLength(250);
    expect(JSON.parse(lines[0]!).id).toBe('u0');
    expect(mockRename).toHaveBeenCalledWith(expect.stringContaining('.migrate-tmp'), '/test/data/usage.ndjson');
    expect(mockRename).toHaveBeenCalledWith('/test/data/usage.json', '/test/data/usage.json.migrated');
  });

  it('throws and cleans up the temp file when the round-trip line count does not match', async () => {
    mockAccess.mockRejectedValue(enoent());
    const records = [{ id: 'u1' }, { id: 'u2' }];
    mockReadFile.mockImplementation(((p: string) => {
      if (p === '/test/data/usage.json') return Promise.resolve(JSON.stringify(records));
      // Simulate a corrupted read-back: fewer lines than were meant to be written.
      if (String(p).endsWith('.migrate-tmp')) return Promise.resolve(`${JSON.stringify(records[0])}\n`);
      return Promise.reject(new Error(`unexpected readFile path ${p}`));
    }) as any);

    await expect(migrateUsageToNdjson()).rejects.toThrow('line-count mismatch');
    expect(mockUnlink).toHaveBeenCalled();
    expect(mockRename).not.toHaveBeenCalled();
  });
});

// ─── migrateOrchestratorCandidateOrder (PR-C: candidate weight → array order) ──

describe('migrateOrchestratorCandidateOrder', () => {
  it('AC4: sorts candidates descending by legacy weight, strips weight from each', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [],
        candidates: [
          { routerId: 'r1', weight: 1 },
          { routerId: 'r2', weight: 5 },
          { routerId: 'r3', weight: 3 },
        ],
      },
    ] as any);

    const count = await migrateOrchestratorCandidateOrder();

    expect(count).toBe(1);
    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    expect(saved.candidates.map((c: any) => c.routerId)).toEqual(['r2', 'r3', 'r1']);
    expect(saved.candidates.every((c: any) => !('weight' in c))).toBe(true);
  });

  it('AC5: duplicate weights produce a stable, deterministic order (original array order preserved among ties)', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [],
        candidates: [
          { routerId: 'r1', weight: 2 },
          { routerId: 'r2', weight: 2 },
          { routerId: 'r3', weight: 4 },
        ],
      },
    ] as any);

    const first = await migrateOrchestratorCandidateOrder();
    const firstOrder = (mockWriteConfig.mock.calls[0]![1] as any[])[0].candidates.map((c: any) => c.routerId);
    expect(first).toBe(1);
    expect(firstOrder).toEqual(['r3', 'r1', 'r2']);

    // Running again on the already-stripped (idempotent) shape: no-op, same order untouched.
    vi.clearAllMocks();
    mockReadConfig.mockResolvedValue([
      { id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [], candidates: [{ routerId: 'r3' }, { routerId: 'r1' }, { routerId: 'r2' }] },
    ] as any);
    const second = await migrateOrchestratorCandidateOrder();
    expect(second).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('AC6: zero or missing weight lands last, no error', async () => {
    mockReadConfig.mockResolvedValue([
      {
        id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [],
        candidates: [
          { routerId: 'r1', weight: 0 },
          { routerId: 'r2' }, // missing weight entirely
          { routerId: 'r3', weight: 3 },
        ],
      },
    ] as any);

    const count = await migrateOrchestratorCandidateOrder();

    expect(count).toBe(1);
    const saved = (mockWriteConfig.mock.calls[0]![1] as any[])[0];
    // r3 (positive weight) first; r1 (weight 0) before r2 (missing → -Infinity)
    expect(saved.candidates.map((c: any) => c.routerId)).toEqual(['r3', 'r1', 'r2']);
  });

  it('EC1: a single-candidate orchestrator is left unchanged, no sort/write', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [], candidates: [{ routerId: 'r1', weight: 5 }] },
    ] as any);

    const count = await migrateOrchestratorCandidateOrder();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('EC2: a zero-candidate orchestrator is a no-op', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [], candidates: [] },
    ] as any);

    const count = await migrateOrchestratorCandidateOrder();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('leaves non-orchestrator routers and already-migrated orchestrators untouched', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'r1', name: 'Plain', models: [], tokens: [], members: [] }, // kind defaults to 'router'
      {
        id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [],
        candidates: [{ routerId: 'r1' }, { routerId: 'r2' }], // no legacy weight — already migrated
      },
    ] as any);

    const count = await migrateOrchestratorCandidateOrder();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });

  it('is idempotent: running twice on the same legacy input only writes once', async () => {
    const legacy = [
      {
        id: 'o1', name: 'Orc', kind: 'orchestrator', models: [], tokens: [], members: [],
        candidates: [{ routerId: 'r1', weight: 1 }, { routerId: 'r2', weight: 2 }],
      },
    ];
    mockReadConfig.mockResolvedValueOnce(legacy as any);
    const count1 = await migrateOrchestratorCandidateOrder();
    expect(count1).toBe(1);
    const migrated = (mockWriteConfig.mock.calls[0]![1] as any[]);

    vi.clearAllMocks();
    mockReadConfig.mockResolvedValueOnce(migrated as any);
    const count2 = await migrateOrchestratorCandidateOrder();
    expect(count2).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

// ─── migrateUserRouterIds (RTR-01: backfill routerIds on pre-existing users) ─

describe('migrateUserRouterIds', () => {
  it('backfills routerIds: [] on users missing the field, writes users back', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'u1', email: 'a@a.com', roleId: 'admin' },
      { id: 'u2', email: 'b@b.com', roleId: 'member', routerIds: ['p1'] },
    ] as any);

    const count = await migrateUserRouterIds();

    expect(count).toBe(1);
    const saved = mockWriteConfig.mock.calls[0]![1] as any[];
    expect(saved[0].routerIds).toEqual([]);
    expect(saved[1].routerIds).toEqual(['p1']);
  });

  it('EC1: every user already has routerIds → no-op, no write', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'u1', email: 'a@a.com', roleId: 'admin', routerIds: [] },
    ] as any);

    const count = await migrateUserRouterIds();

    expect(count).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});

describe('migrateMemberOrigin (ROUT-781)', () => {
  it('marks first admin as creator, the rest as assigned, and is idempotent', async () => {
    mockReadConfig.mockResolvedValue([
      { id: 'r1', members: [{ userId: 'a', role: 'admin' }, { userId: 'b', role: 'admin' }] },
      { id: 'r2', members: [{ userId: 'a', role: 'viewer', origin: 'assigned' }] },
    ] as any);
    expect(await migrateMemberOrigin()).toBe(1);
    const saved = mockWriteConfig.mock.calls[0]![1] as any[];
    expect(saved[0].members.map((m: any) => m.origin)).toEqual(['creator', 'assigned']);
    mockWriteConfig.mockClear();
    mockReadConfig.mockResolvedValue(saved as any);
    expect(await migrateMemberOrigin()).toBe(0);
    expect(mockWriteConfig).not.toHaveBeenCalled();
  });
});
