import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { EffectivePolicies, EffectiveProfiles } from './EffectivePolicies';

describe('EffectivePolicies (ROUT-685)', () => {
  it('shows translated names, settings and the disabled state in words', () => {
    render(<EffectivePolicies policies={[{ type: 'llm', enabled: true, config: { model: 'a/b', n: 2 } }, { type: 'health', enabled: false }]} />);
    expect(screen.getByText('AI routing policy')).toBeInTheDocument();
    expect(screen.getByText('Model: a/b · n: 2')).toBeInTheDocument();
    expect(screen.getByText(/Health policy/).closest('li')!.textContent).toContain('Disabled');
  });
  it('labels known settings in the editor words and keeps unknown keys as stored', () => {
    render(<EffectivePolicies policies={[
      { type: 'health', enabled: true, config: { circuitBreaker: 0.5, minSuccessRate: 0.9 } },
      { type: 'llm', enabled: true, config: { thinking: true, memory: false, fallbackModelIds: ['a', 'b'], additionalPromptInfo: 'x'.repeat(200) } },
      { type: 'semantic-intent', enabled: true, config: { intents: { code: {}, chat: {} }, absolute_threshold: 0.6 } },
    ]} />);
    expect(screen.getByText('Circuit breaker: 0.5 · minSuccessRate: 0.9')).toBeInTheDocument();
    const llm = screen.getByText(/^Thinking: yes/).textContent!;
    expect(llm).toContain('Memory: no · Fallback models: a, b · Additional prompt info: ');
    expect(llm.endsWith('…')).toBe(true);
    expect(llm.length).toBeLessThan(200);
    expect(screen.getByText('Intents: code, chat · Confidence threshold: 0.6')).toBeInTheDocument();
  });
  it('shows a decision policy set by CLI without any raw key (ROUT-894)', () => {
    render(<EffectivePolicies policies={[
      { type: 'decision', enabled: true, config: { mode: 'models', model: 'ts/jev-latest', fallbackModelIds: ['ts2/jev-latest'], timeoutMs: 4000, minConfidence: 0.6 } },
    ]} />);
    expect(screen.getByText('Decision policy')).toBeInTheDocument();
    expect(screen.getByText('Mode: Models · Model: ts/jev-latest · Fallback models: ts2/jev-latest · Wait at most (ms): 4000 · Minimum confidence: 0.6')).toBeInTheDocument();
  });
  it('shows the intents of a decision policy by name and its mode in words (ROUT-895)', () => {
    render(<EffectivePolicies policies={[
      { type: 'decision', enabled: true, config: { mode: 'intents', model: 'ts/jev-latest', intents: { 'customer support': { examples: ['refund'], candidate_models: ['a/x'] }, development: { examples: ['fix'], candidate_models: ['a/y'] } } } },
    ]} />);
    expect(screen.getByText('Mode: Intents · Model: ts/jev-latest · Intents: customer support, development')).toBeInTheDocument();
  });
  it('names window kinds in the editor words, not as stored keys (ROUT-572)', () => {
    render(<EffectivePolicies policies={[
      { type: 'window-pacing', enabled: true, config: { kinds: ['session', 'weekly', 'rolling', 'custom'], gain: 2 } },
    ]} />);
    expect(screen.getByText('Windows considered: Session, Week, Rolling (length in the window name), custom · Steepness: 2')).toBeInTheDocument();
  });
  it('names quota-throttle settings in the editor words, not as stored keys (ROUT-1374)', () => {
    render(<EffectivePolicies policies={[
      { type: 'quota-throttle', enabled: true, config: { dayCap: 80, rateControl: false, timezone: 'Europe/Rome', kinds: ['weekly'] } },
    ]} />);
    expect(screen.getByText('Session windows, day (%): 80 · Follow the pace of use: no · Time zone: Europe/Rome · Windows considered: Week')).toBeInTheDocument();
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
  it('says which models the AI routing policy really asks, as the service reports them (ROUT-1120)', () => {
    render(<EffectiveProfiles eff={{ ...base, llmRouting: { model: 'a/main', fallbackModelIds: ['b/one', 'c/two'], timeoutMs: 8000, source: 'router' } }} />);
    expect(screen.getByText('a/main → b/one → c/two · Wait at most (ms): 8000')).toBeInTheDocument();
  });
});
