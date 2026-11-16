import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EffectivePolicies, EffectiveProfiles } from './EffectivePolicies';

describe('EffectivePolicies (ROUT-685)', () => {
  it('shows translated names, settings and the disabled state in words', () => {
    render(<EffectivePolicies policies={[{ type: 'llm', enabled: true, config: { model: 'a/b', n: 2 } }, { type: 'health', enabled: false }]} />);
    expect(screen.getByText('AI Routing Policy')).toBeInTheDocument();
    expect(screen.getByText('model: a/b · n: 2')).toBeInTheDocument();
    expect(screen.getByText(/Health Policy/).closest('li')!.textContent).toContain('Disabled');
  });
  it('says there are no policies', () => {
    render(<EffectivePolicies policies={[]} />);
    expect(screen.getByText('No policies')).toBeInTheDocument();
  });
});

describe('EffectiveProfiles', () => {
  const base = { routingProfile: null, optimizerProfile: null, policies: [], policiesSource: 'router' as const, rankingAlgorithm: 'default' as const };
  it('names both profiles', () => {
    render(<EffectiveProfiles eff={{ ...base, routingProfile: { id: 'a', label: 'Coding', version: 4, builtin: false }, optimizerProfile: { id: 'o', label: 'Lean', version: 1, builtin: true } }} />);
    expect(screen.getByText('Coding (v4)')).toBeInTheDocument();
    expect(screen.getByText('Lean (v1)')).toBeInTheDocument();
  });
  it('flags a profile that no longer exists and renders nothing when none is used', () => {
    const { container, rerender } = render(<EffectiveProfiles eff={{ ...base, unresolvedProfileId: 'gone' }} />);
    expect(screen.getByText(/gone \(not found/)).toBeInTheDocument();
    rerender(<EffectiveProfiles eff={base} />);
    expect(container).toBeEmptyDOMElement();
  });
});
