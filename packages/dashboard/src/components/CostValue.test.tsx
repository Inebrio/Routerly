import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import i18n from '../i18n';
import { CostValue } from './CostValue';

const text = (props: Parameters<typeof CostValue>[0]) => { const { container } = render(<CostValue {...props} />); return container; };

describe('CostValue', () => {
  it('renders nothing without a value', () => { expect(text({ usd: undefined }).textContent).toBe(''); });
  it('free local model stays $0', () => { expect(text({ usd: 0 }).textContent).toBe('$0'); });
  it('untracked price is a muted dash', () => {
    const c = text({ usd: null });
    expect(c.textContent).toBe('—');
    expect(c.querySelector('.text-muted')).not.toBeNull();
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
