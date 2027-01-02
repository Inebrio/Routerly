import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../i18n';
import { CostValue } from './CostValue';

const text = (props: Parameters<typeof CostValue>[0]) => { const { container } = render(<CostValue {...props} />); return container; };

describe('CostValue', () => {
  it('renders nothing without a value', () => { expect(text({ usd: undefined }).textContent).toBe(''); });
  it('free local model stays $0', () => { expect(text({ usd: 0 }).textContent).toBe('$0'); });
  it('unknown cost is a muted n/a, never a dash or $0', () => {
    const c = text({ usd: null });
    expect(c.textContent).toBe('n/a');
    expect(c.querySelector('.text-muted')).not.toBeNull();
    expect(c.querySelector('span')?.getAttribute('title')).toBe(i18n.t('timeline.list.unknownCost'));
  });
  it('a zero cost is $0, not unknown', () => { expect(text({ usd: 0, excludedCalls: 0 }).textContent).toBe('$0'); });
  it('a partial amount says how many calls it leaves out', () => {
    expect(text({ usd: 0.5, excludedCalls: 2 }).textContent).toBe('$0.5 (+2 n/a)');
  });
  it('a mixed total with excluded calls keeps the subscription label and the count', () => {
    expect(text({ usd: 0.5, subscriptionCalls: 2, excludedCalls: 2 }).textContent).toBe(`$0.5 ${i18n.t('common.cost.plusSubscription')} (+2 n/a)`);
  });
  it('a subscription-only total shows the label alone, never the count', () => {
    expect(text({ usd: 0, subscriptionOnly: true, excludedCalls: 2 }).textContent).toBe(i18n.t('common.cost.subscription'));
  });
  it('an unknown cost shows n/a alone, even with excluded calls', () => {
    expect(text({ usd: null, excludedCalls: 2 }).textContent).toBe('n/a');
  });
  it('subscription call shows the label, never $0, even with a null or zero amount', () => {
    for (const usd of [0, null]) {
      const { container, unmount } = render(<CostValue usd={usd} billing="subscription" />);
      expect(container.textContent).toBe(i18n.t('common.cost.subscription'));
      expect(container.textContent).not.toContain('$0');
      unmount();
    }
  });
  it('total of only subscription calls shows the label', () => {
    expect(text({ usd: 0, subscriptionOnly: true, subscriptionCalls: 2 }).textContent).toBe(i18n.t('common.cost.subscription'));
  });
  it('mixed total: amount plus subscription, with the count in the title', () => {
    const c = text({ usd: 0.5, subscriptionCalls: 2 });
    expect(c.textContent).toBe(`$0.5 ${i18n.t('common.cost.plusSubscription')}`);
    expect(c.querySelector('span')?.getAttribute('title')).toBe(i18n.t('common.cost.subscriptionCalls', { count: 2 }));
  });
  it('oauth provider with a price shows the amount', () => { expect(text({ usd: 0.0123 }).textContent).toBe('$0.0123'); });
  it('pay per use amount with no subscription calls has no suffix', () => { expect(text({ usd: 1.5, subscriptionCalls: 0 }).textContent).toBe('$1.5'); });
});
