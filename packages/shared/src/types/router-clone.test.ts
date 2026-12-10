import { describe, it, expect } from 'vitest';
import { cloneName, sameNameScope, routerClonePermissions } from './router-clone.js';
import type { RouterConfig } from './config.js';

describe('cloneName', () => {
  it('adds " copy" when free', () => {
    expect(cloneName('Main', [])).toBe('Main copy');
  });
  it('counts up from 2 when taken', () => {
    expect(cloneName('Main', ['Main copy'])).toBe('Main copy 2');
    expect(cloneName('Main', ['Main copy', 'Main copy 2'])).toBe('Main copy 3');
  });
  it('ignores case and surrounding space in what is taken', () => {
    expect(cloneName('Main', ['  MAIN COPY '])).toBe('Main copy 2');
  });
  it('uses the given pattern', () => {
    expect(cloneName('Main', [], 'Copia di {{label}}')).toBe('Copia di Main');
    expect(cloneName('Main', ['copia di main'], 'Copia di {{label}}')).toBe('Copia di Main 2');
  });
  it('keeps replacement patterns in the source name as typed', () => {
    expect(cloneName('Costo $& $1', [], 'Copia di {{label}}')).toBe('Copia di Costo $& $1');
  });
  it('keeps a 300-character name whole', () => {
    const long = 'x'.repeat(300);
    expect(cloneName(long, [])).toBe(`${long} copy`);
  });
});

describe('sameNameScope', () => {
  const kinds = [undefined, 'router', 'orchestrator', 'passthrough'] as const;
  it('passthrough only with passthrough, the others between them', () => {
    for (const a of kinds) for (const b of kinds) {
      expect(sameNameScope(a, b)).toBe((a === 'passthrough') === (b === 'passthrough'));
    }
  });
});

describe('routerClonePermissions', () => {
  const base = { id: 'r', name: 'R', tokens: [], members: [], models: [] } as RouterConfig;
  it('router:write only for a plain router and for switched-off values', () => {
    expect(routerClonePermissions(base)).toEqual(['router:write']);
    expect(routerClonePermissions({
      ...base, optimizers: { steps: [] }, optimizersEnabled: false, compactor: { enabled: false } as never,
      rewrite: { enabled: false } as never, inhibitCacheRewrites: false, traceContent: false,
    })).toEqual(['router:write']);
  });
  it.each([
    ['optimizer steps', { optimizers: { steps: [{}] } }],
    ['optimizersEnabled', { optimizersEnabled: true }],
    ['compactor', { compactor: { enabled: true } }],
    ['rewrite', { rewrite: { enabled: true } }],
    ['inhibitCacheRewrites', { inhibitCacheRewrites: true }],
  ])('adds optimizers:manage for %s', (_n, extra) => {
    expect(routerClonePermissions({ ...base, ...extra } as unknown as RouterConfig)).toEqual(['router:write', 'optimizers:manage']);
  });
  it('adds trace:capture for traceContent', () => {
    expect(routerClonePermissions({ ...base, traceContent: true })).toEqual(['router:write', 'trace:capture']);
  });
  it('lists both when both apply', () => {
    expect(routerClonePermissions({ ...base, traceContent: true, optimizersEnabled: true })).toEqual(['router:write', 'optimizers:manage', 'trace:capture']);
  });
});
