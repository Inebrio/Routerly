import React, { useState } from 'react';
import { describe, it, expect } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { RoutingPoliciesEditor, mkPolicyId, type PolicyItem } from './RoutingPoliciesEditor';
import { contextPolicyError, policiesConfigError } from './routingPolicyValidation';

let latest: PolicyItem[] = [];

function Harness({ initial, context }: { initial: PolicyItem[]; context?: 'router' | 'orchestrator' }) {
  const [policies, setPolicies] = useState(initial);
  latest = policies;
  return <RoutingPoliciesEditor policies={policies} setPolicies={setPolicies} availableModels={[]} {...(context && { kind: context })} />;
}

const ctx = (config?: Record<string, unknown>): PolicyItem => ({ internalId: mkPolicyId(), type: 'context', enabled: true, ...(config && { config }) });

describe('context policy compaction fields', () => {
  it('hides ratio and score until allowCompaction is on, then stores values', () => {
    render(<Harness initial={[ctx()]} />);
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(latest[0]!.config).toEqual({ allowCompaction: true });
    const [ratio, score] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect(ratio!.placeholder).toBe('2');
    expect(score!.placeholder).toBe('0.8');
    fireEvent.change(ratio!, { target: { value: '3' } });
    fireEvent.change(score!, { target: { value: '0.6' } });
    expect(latest[0]!.config).toEqual({ allowCompaction: true, feasibilityRatio: 3, compactScore: 0.6 });
  });

  it('omits emptied fields and drops everything when toggled off', () => {
    render(<Harness initial={[ctx({ allowCompaction: true, feasibilityRatio: 3 })]} />);
    fireEvent.change(screen.getAllByRole('spinbutton')[0]!, { target: { value: '' } });
    expect(latest[0]!.config).toEqual({ allowCompaction: true });
    expect('feasibilityRatio' in latest[0]!.config!).toBe(false);
    fireEvent.click(screen.getByRole('checkbox'));
    expect(latest[0]!.config).toBeUndefined();
  });

  it('shows an inline error for an invalid ratio and score', () => {
    render(<Harness initial={[ctx({ allowCompaction: true })]} />);
    const [ratio, score] = screen.getAllByRole('spinbutton');
    fireEvent.change(ratio!, { target: { value: '1' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.context.ratioInvalid');
    fireEvent.change(ratio!, { target: { value: '2' } });
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(score!, { target: { value: '1.5' } });
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(policiesConfigError(latest)).toBe('common.routingPolicies.context.scoreInvalid');
  });

  it('is hidden in orchestrator context', () => {
    render(<Harness initial={[ctx({ allowCompaction: true })]} context="orchestrator" />);
    expect(screen.queryAllByRole('spinbutton')).toHaveLength(0);
  });
});

describe('contextPolicyError', () => {
  it('mirrors server bounds', () => {
    expect(contextPolicyError(undefined)).toBeUndefined();
    expect(contextPolicyError({ feasibilityRatio: 1.01, compactScore: 0 })).toBeUndefined();
    expect(contextPolicyError({ compactScore: 1 })).toBeUndefined();
    expect(contextPolicyError({ feasibilityRatio: 1 })).toBeDefined();
    expect(contextPolicyError({ feasibilityRatio: NaN })).toBeDefined();
    expect(contextPolicyError({ compactScore: -0.1 })).toBeDefined();
  });
});

describe('budget-remaining near-limit penalty (ROUT-683)', () => {
  it('stores nearLimit and penalty as policy config (scores only)', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'budget-remaining', enabled: true }]} />);
    const [near, penalty] = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.change(near!, { target: { value: '0.8' } });
    fireEvent.change(penalty!, { target: { value: '0.5' } });
    expect(latest[0]!.config).toMatchObject({ nearLimit: 0.8, penalty: 0.5 });
  });
});

describe('quota-reserve reserve percentage (ROUT-573)', () => {
  it('stores an integer 0-100, clamps, and omits the value when emptied (default 20 shown as placeholder)', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'quota-reserve', enabled: true }]} />);
    // L13: the threshold is a parameter, kept in the closed Advanced settings.
    expect(screen.queryByRole('spinbutton')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /advanced settings/i }));
    const input = screen.getByRole('spinbutton') as HTMLInputElement;
    expect(input.placeholder).toBe('20');
    fireEvent.change(input, { target: { value: '35.4' } });
    expect(latest[0]!.config).toEqual({ reservePercent: 35 });
    fireEvent.change(input, { target: { value: '250' } });
    expect(latest[0]!.config).toEqual({ reservePercent: 100 });
    fireEvent.change(input, { target: { value: '' } });
    expect(latest[0]!.config!.reservePercent).toBeUndefined();
  });

  it('opens the Advanced settings by itself when a custom reserve is saved', () => {
    render(<Harness initial={[{ internalId: mkPolicyId(), type: 'quota-reserve', enabled: true, config: { reservePercent: 30 } }]} />);
    expect((screen.getByRole('spinbutton') as HTMLInputElement).value).toBe('30');
  });
});
