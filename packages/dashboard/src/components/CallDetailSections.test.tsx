import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { OptimizationsSection } from './CallDetailSections';
import type { CallSummary } from '@routerly/shared';
import type { UsageRecord } from '../api';

const summary = { callType: 'completion', cost: {} } as unknown as CallSummary;

// RLY-739: the recap of a judge over budget names the block and counts nothing.
describe('call detail: guardrail judge over budget', () => {
  it('shows the block in words, without inventing rule counters', () => {
    const record = { trace: [{ panel: 'router-response', message: 'trace:recap', details: { guardrails: { blockedBy: 'budget' } } }] } as unknown as UsageRecord;
    render(<MemoryRouter><OptimizationsSection s={summary} record={record} /></MemoryRouter>);
    const block = screen.getByTestId('opt-guardrails').textContent;
    expect(block).toContain('Budget exceeded');
    expect(block).not.toMatch(/Rules|Triggered|Skipped|budget$/);
  });
});
