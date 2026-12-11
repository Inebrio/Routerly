import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CostSection } from './CallDetailSections';
import type { CallSummary } from '@routerly/shared';
import type { UsageRecord } from '../api';

const summary = { callType: 'completion', cost: { costUsd: 0.01, routing: { calls: [], costUsd: 0 }, requestTotalExcludes: [] } } as unknown as CallSummary;
const show = (record: Partial<UsageRecord>) => render(<MemoryRouter><CostSection s={summary} record={record as UsageRecord} /></MemoryRouter>);

describe('call detail: applied price (ROUT-1328)', () => {
  it('shows the price and the window applied', () => {
    show({ priceInput: 0.07, priceOutput: 0.14, priceWindow: 'Night' });
    expect(screen.getByTestId('applied-price').textContent).toContain('window: Night');
    expect(screen.getByTestId('applied-price').textContent).toContain('per 1M tokens');
  });
  it('says base price without a window', () => {
    show({ priceInput: 1, priceOutput: 2 });
    expect(screen.getByTestId('applied-price').textContent).toContain('base price');
  });
  it('leaves the item out on a record without the price', () => {
    show({});
    expect(screen.queryByTestId('applied-price')).toBeNull();
  });
});
