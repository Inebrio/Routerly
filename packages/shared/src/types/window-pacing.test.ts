import { describe, it, expect } from 'vitest';
import { windowPacingConfigIssues as issues } from './window-pacing.js';

describe('windowPacingConfigIssues', () => {
  it('accepts absent, empty and full configs', () => {
    expect(issues(undefined)).toEqual([]);
    expect(issues({})).toEqual([]);
    expect(issues({ kinds: ['session', 'rolling'], gain: 0.1, nearReset: 0, nearResetBoost: 5, minElapsed: 0.5 })).toEqual([]);
  });
  it('rejects unknown keys (typos)', () => {
    expect(issues({ gian: 1 })).toMatchObject([{ path: 'gian', code: 'unknown_key' }]);
  });
  it('rejects out of range and non numbers, edges included', () => {
    expect(issues({ gain: -1 })).toMatchObject([{ path: 'gain', code: 'out_of_range' }]);
    expect(issues({ gain: 10.01 })[0]?.code).toBe('out_of_range');
    expect(issues({ nearReset: 1.1 })[0]?.code).toBe('out_of_range');
    expect(issues({ nearResetBoost: 0.9 })[0]?.code).toBe('out_of_range');
    expect(issues({ minElapsed: 0.6 })[0]?.code).toBe('out_of_range');
    expect(issues({ gain: '2' })[0]?.code).toBe('not_a_number');
    expect(issues({ gain: NaN })[0]?.code).toBe('not_a_number');
  });
  it('validates kinds', () => {
    expect(issues({ kinds: [] })[0]?.code).toBe('empty_kinds');
    expect(issues({ kinds: 'session' })[0]?.code).toBe('empty_kinds');
    expect(issues({ kinds: ['session', 'hourly'] })).toMatchObject([{ path: 'kinds[1]', code: 'invalid_kind' }]);
    expect(issues({ kinds: ['daily', 'daily'] })).toMatchObject([{ path: 'kinds[1]', code: 'duplicate_kind' }]);
  });
  it('rejects a non object', () => {
    expect(issues([])[0]?.code).toBe('not_an_object');
    expect(issues('x')[0]?.code).toBe('not_an_object');
  });
});
