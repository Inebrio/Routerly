import { describe, it, expect, vi } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SubTabs } from './SubTabs';
import { SectionTabs } from './SectionTabs';

describe('SubTabs', () => {
  it('marks the selected tab, shows the count as a badge and reports the change', () => {
    const onChange = vi.fn();
    render(<SubTabs label="x" value="a" onChange={onChange} tabs={[{ key: 'a', label: 'Alpha', count: 7 }, { key: 'b', label: 'Beta' }]} />);
    expect(screen.getByRole('tab', { name: /Alpha/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('7').className).toContain('tab-badge');
    expect(screen.getByRole('tab', { name: 'Beta' }).querySelector('.tab-badge')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Beta' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });
});

describe('SectionTabs', () => {
  it('renders links, a disabled tab without link and the explicit active override', () => {
    render(<MemoryRouter initialEntries={['/x']}><SectionTabs label="s" tabs={[
      { to: '/x', label: 'One' }, { to: '/y', label: 'Two', disabled: true, hint: 'save first' }, { to: '/z', label: 'Three', active: true },
    ]} /></MemoryRouter>);
    expect(screen.getByRole('tab', { name: 'One' }).className).toContain('active');
    const two = screen.getByRole('tab', { name: 'Two' });
    expect(two.getAttribute('aria-disabled')).toBe('true');
    expect(two.getAttribute('href')).toBeNull();
    expect(screen.getByRole('tab', { name: 'Three' }).className).toContain('active');
  });
});
