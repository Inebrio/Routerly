import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Facts } from './Facts';

describe('Facts (ROUT-1298)', () => {
  it('marks every fact and its label so a figure is tied to what it measures', () => {
    const { container } = render(<Facts items={[['Latency', '1s'], ['Cost', '$1']]} />);
    const facts = container.querySelectorAll('[data-fact]');
    expect(facts).toHaveLength(2);
    expect(facts[0]!.querySelector('[data-fact-label]')!.textContent).toBe('Latency');
  });

  it('a hint is a focusable info icon named after the hint, the visible label unchanged', () => {
    render(<Facts items={[['Latency', '1s', 'Measured from the arrival of the request']]} />);
    const icon = screen.getByRole('img', { name: 'Measured from the arrival of the request' });
    expect(icon.getAttribute('tabindex')).toBe('0');
    expect(icon.getAttribute('title')).toBe('Measured from the arrival of the request');
    expect(document.querySelector('[data-fact-label]')!.textContent).toBe('Latency');
  });

  it('without a hint there is no icon', () => {
    render(<Facts items={[['Latency', '1s']]} />);
    expect(screen.queryByRole('img')).toBeNull();
  });

  it('a label with an anchor is a link to it', () => {
    render(<Facts items={[['Model', 'gpt-5', undefined, '#call-decision']]} />);
    expect(screen.getByRole('link', { name: 'Model' }).getAttribute('href')).toBe('#call-decision');
  });
});
