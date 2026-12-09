import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { CostCard } from './savings';

const savings = { baselines: [{ modelId: 'x/big', cost: 10, costDelta: 5, costDeltaPercent: 50, paid: true }] } as never;
const text = (ui: React.ReactElement) => { const { container } = render(<MemoryRouter>{ui}</MemoryRouter>); return container.textContent ?? ''; };

describe('CostCard — subscription (ROUT-1352)', () => {
  it('subscription only: the label, never $0, no saving', () => {
    const t = text(<CostCard totalCost={0} subscriptionCalls={3} subscriptionOnly savings={savings} />);
    expect(t).toContain('Included in the subscription');
    expect(t).not.toContain('$0');
    expect(t).not.toContain('saved');
  });
  it('mixed: the amount + subscription, the number of included calls, no saving', () => {
    const t = text(<CostCard totalCost={1.5} subscriptionCalls={2} savings={savings} />);
    expect(t).toContain('$1.5000 + subscription');
    expect(t).toContain('2 calls included in the subscription');
    expect(t).not.toContain('saved');
  });
  it('pay per use: unchanged', () => {
    const t = text(<CostCard totalCost={1.5} savings={savings} />);
    expect(t).toContain('$1.5000');
    expect(t).not.toContain('subscription');
  });
});
