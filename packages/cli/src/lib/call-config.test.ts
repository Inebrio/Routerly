import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printCallConfig, readCallConfigArg } from './call-config.js';

afterEach(() => vi.restoreAllMocks());

describe('call configuration CLI helpers', () => {
  it('reads inline JSON and reports invalid JSON', () => {
    expect(readCallConfigArg('{"enabled":true}')).toEqual({ enabled: true });
    expect(() => readCallConfigArg('{invalid')).toThrow('Invalid call configuration JSON:');
  });

  it('reads configuration from a file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'routerly-call-config-'));
    try {
      const path = join(dir, 'config.json');
      writeFileSync(path, '{"enabled":false}');
      expect(readCallConfigArg('@' + path)).toEqual({ enabled: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('describes a missing configuration', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig(undefined);
    expect(log).toHaveBeenCalledWith(expect.stringContaining('(not configured)'));
  });

  it('prints defaults for disabled configuration with empty settings', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig({ enabled: false, tiers: {} } as never);
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('no');
    expect(output).toContain('(keep all)');
    expect(output).toContain('(no settings)');
  });

  it('prints configured thresholds, client values and tier settings', () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    printCallConfig({
      enabled: true,
      thresholds: { mediumFromTokens: 123, highFromTokens: 456 },
      clientValues: { effort: 'high' },
      tiers: {
        low: { effort: 'low', maxOutputTokens: 42, verbosity: 'high' },
        medium: { maxOutputTokens: 0 },
        high: { verbosity: 'low' },
      },
    } as never, '>>');
    const output = log.mock.calls.flat().join('\n');
    expect(output).toContain('>>');
    expect(output).toContain('medium from 123 tokens, high from 456 tokens');
    expect(output).toContain('effort=high');
    expect(output).toContain('max-output-tokens=42');
    expect(output).toContain('verbosity=high');
  });
});
