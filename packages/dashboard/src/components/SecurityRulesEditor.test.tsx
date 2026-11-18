import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import type { PiiPolicy } from '@routerly/shared';
import { SecurityRulesEditor } from './SecurityRulesEditor';

// No real network: the judge-model picker calls getModels on mount.
vi.mock('../api', async (orig) => ({ ...(await orig<typeof import('../api')>()), getModels: vi.fn().mockResolvedValue([]) }));

function setup(policy: PiiPolicy) {
  let current: PiiPolicy[] = [policy];
  const setPii = vi.fn((u: PiiPolicy[] | ((p: PiiPolicy[]) => PiiPolicy[])) => { current = typeof u === 'function' ? u(current) : u; });
  render(<SecurityRulesEditor rules={[]} setRules={vi.fn()} piiPolicies={[policy]} setPiiPolicies={setPii} />);
  return { get: () => current[0]! };
}

describe('SecurityRulesEditor PII mode (ROUT-565)', () => {
  it('defaults to redact and switches to reversible, moving a response-only target to request', () => {
    const s = setup({ enabled: true, target: 'response', entities: ['EMAIL'] });
    const select = screen.getByLabelText('Mode') as HTMLSelectElement;
    expect(select.value).toBe('redact');
    fireEvent.change(select, { target: { value: 'reversible' } });
    expect(s.get().mode).toBe('reversible');
    expect(s.get().target).toBe('request');
  });

  it('reversible: explains the limits, hides the streaming buffer and the target choice (always request in, answer restored)', () => {
    setup({ enabled: true, target: 'both', mode: 'reversible', entities: ['EMAIL'] });
    expect(screen.getByText(/in memory for one request only/)).toBeInTheDocument();
    expect(screen.queryByText('Streaming buffer size (characters)')).toBeNull();
    expect(screen.queryByLabelText('response')).toBeNull();
    expect(screen.queryByLabelText('request')).toBeNull();
  });
});
