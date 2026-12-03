import { describe, it, expect, vi, afterEach } from 'vitest';
import { warnIfFeatureOff } from './feature-switch.js';

afterEach(() => vi.restoreAllMocks());

describe('warnIfFeatureOff', () => {
  it('writes the switch command on stderr when the switch is off or unset', () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    warnIfFeatureOff({ name: 'my api' }, 'security');
    warnIfFeatureOff({ name: 'my api', securityEnabled: false }, 'security');
    expect(errors).toHaveLength(2);
    expect(errors[0]).toContain('security is off on "my api": saved, but it acts only after: routerly router edit "my api" --security');
    expect(log).not.toHaveBeenCalled();
  });

  it('is silent when the switch is on, and uses its own flag per feature', () => {
    const errors: string[] = [];
    vi.spyOn(console, 'error').mockImplementation((...a) => errors.push(a.join(' ')));
    warnIfFeatureOff({ name: 'r', securityEnabled: true }, 'security');
    warnIfFeatureOff({ name: 'r', optimizersEnabled: true }, 'optimizers');
    warnIfFeatureOff({ name: 'r' }, 'optimizers');
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('optimizers are off');
    expect(errors[0]).toContain('--optimizers');
  });
});
