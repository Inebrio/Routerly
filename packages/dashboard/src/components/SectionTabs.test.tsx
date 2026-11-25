import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { SectionTabs } from './SectionTabs';
import { SubTabs } from './SubTabs';

const tabs = [
  { to: '/a', label: 'Alpha', end: true },
  { to: '/b', label: 'Beta' },
  { to: '/c', label: 'Gamma', disabled: true, hint: 'Save first' },
];

function size(el: HTMLElement, o: { scrollWidth: number; clientWidth: number; scrollLeft?: number }) {
  Object.defineProperty(el, 'scrollWidth', { value: o.scrollWidth, configurable: true });
  Object.defineProperty(el, 'clientWidth', { value: o.clientWidth, configurable: true });
  el.scrollLeft = o.scrollLeft ?? 0;
}
const wheel = (el: HTMLElement, init: WheelEventInit) => {
  const e = new WheelEvent('wheel', { cancelable: true, bubbles: true, ...init });
  el.dispatchEvent(e);
  return e;
};

describe('SectionTabs', () => {
  beforeEach(() => { document.documentElement.removeAttribute('dir'); });

  it('renders roles, active tab and a disabled tab with its hint', () => {
    render(<MemoryRouter initialEntries={['/b']}><SectionTabs tabs={tabs} label="Main" /></MemoryRouter>);
    expect(screen.getByRole('tablist', { name: 'Main' })).toBeTruthy();
    expect(screen.getByRole('tab', { name: 'Beta' }).className).toContain('active');
    expect(screen.getByRole('tab', { name: 'Alpha' }).className).not.toContain('active');
    const off = screen.getByRole('tab', { name: 'Gamma' });
    expect(off.getAttribute('aria-disabled')).toBe('true');
    expect(off.getAttribute('title')).toBe('Save first');
  });

  it('brings the active tab into view and again on route change', () => {
    const spy = vi.fn();
    (Element.prototype as unknown as { scrollIntoView: () => void }).scrollIntoView = spy;
    const { rerender } = render(<MemoryRouter initialEntries={['/a']}><SectionTabs tabs={tabs} label="Main" /></MemoryRouter>);
    expect(spy).toHaveBeenCalledWith({ block: 'nearest', inline: 'nearest' });
    rerender(<MemoryRouter initialEntries={['/a']}><SectionTabs tabs={tabs.map(t => ({ ...t, active: t.to === '/b' }))} label="Main" /></MemoryRouter>);
    expect(spy.mock.calls.length).toBeGreaterThan(1);
  });

  describe('overflow', () => {
    const setup = (o: { scrollWidth: number; clientWidth: number; scrollLeft?: number }) => {
      cleanup();
      render(<MemoryRouter><SectionTabs tabs={tabs} label="Main" /></MemoryRouter>);
      const row = screen.getByRole('tablist');
      size(row, o);
      fireEvent.scroll(row);
      return row;
    };

    it('marks only the side that hides tabs', () => {
      let row = setup({ scrollWidth: 1000, clientWidth: 400 });
      expect(row.hasAttribute('data-more-start')).toBe(false);
      expect(row.hasAttribute('data-more-end')).toBe(true);
      size(row, { scrollWidth: 1000, clientWidth: 400, scrollLeft: 600 });
      fireEvent.scroll(row);
      expect(row.hasAttribute('data-more-start')).toBe(true);
      expect(row.hasAttribute('data-more-end')).toBe(false);
      row = setup({ scrollWidth: 400, clientWidth: 400 });
      expect(row.hasAttribute('data-more-start')).toBe(false);
      expect(row.hasAttribute('data-more-end')).toBe(false);
    });

    it('uses the absolute position in RTL (scrollLeft <= 0)', () => {
      const row = setup({ scrollWidth: 1000, clientWidth: 400, scrollLeft: -600 });
      expect(row.hasAttribute('data-more-start')).toBe(true);
      expect(row.hasAttribute('data-more-end')).toBe(false);
    });

    it('turns the vertical wheel into a sideways scroll', () => {
      const row = setup({ scrollWidth: 1000, clientWidth: 400 });
      const e = wheel(row, { deltaY: 100 });
      expect(e.defaultPrevented).toBe(true);
      expect(row.scrollLeft).toBe(100);
    });

    it('converts line-mode wheel deltas', () => {
      const row = setup({ scrollWidth: 1000, clientWidth: 400 });
      wheel(row, { deltaY: 3, deltaMode: 1 });
      expect(row.scrollLeft).toBe(48);
    });

    it('lets the page scroll at the edge, without overflow, or on a horizontal gesture', () => {
      let row = setup({ scrollWidth: 1000, clientWidth: 400, scrollLeft: 600 });
      expect(wheel(row, { deltaY: 100 }).defaultPrevented).toBe(false);
      expect(wheel(row, { deltaY: -100 }).defaultPrevented).toBe(true);
      row = setup({ scrollWidth: 1000, clientWidth: 400, scrollLeft: 0 });
      expect(wheel(row, { deltaY: -100 }).defaultPrevented).toBe(false);
      expect(wheel(row, { deltaX: 300, deltaY: 10 }).defaultPrevented).toBe(false);
      row = setup({ scrollWidth: 400, clientWidth: 400 });
      expect(wheel(row, { deltaY: 100 }).defaultPrevented).toBe(false);
    });

    it('marks the hidden side when the tabs grow after mount, without any scroll', async () => {
      // jsdom has no ResizeObserver: record what the hook observes and fire it by hand.
      const observed: Element[] = [];
      let fire = () => {};
      const Orig = globalThis.ResizeObserver;
      globalThis.ResizeObserver = class {
        constructor(cb: () => void) { fire = cb; }
        observe(t: Element) { observed.push(t); }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
      try {
        cleanup();
        const view = (n: number) => <MemoryRouter><SectionTabs tabs={tabs.slice(0, n)} label="Main" /></MemoryRouter>;
        const { rerender } = render(view(2));
        const row = screen.getByRole('tablist');
        expect(row.hasAttribute('data-more-end')).toBe(false);
        // Labels/fonts settle: the tabs widen, the row keeps its width, no scroll event.
        expect(observed).toContain(row.children[0]);
        size(row, { scrollWidth: 1557, clientWidth: 1136 });
        fire();
        expect(row.hasAttribute('data-more-end')).toBe(true);
        // A tab added later is observed and the mark is recomputed.
        size(row, { scrollWidth: 400, clientWidth: 1136 });
        fire();
        expect(row.hasAttribute('data-more-end')).toBe(false);
        size(row, { scrollWidth: 1600, clientWidth: 1136 });
        rerender(view(3));
        await waitFor(() => expect(row.hasAttribute('data-more-end')).toBe(true));
        expect(observed).toContain(row.children[2]);
      } finally {
        globalThis.ResizeObserver = Orig;
      }
    });

    it('reverses the direction in RTL', () => {
      render(<MemoryRouter><SectionTabs tabs={tabs} label="Main" /></MemoryRouter>);
      const row = screen.getByRole('tablist');
      row.style.direction = 'rtl';
      size(row, { scrollWidth: 1000, clientWidth: 400, scrollLeft: 0 });
      const e = wheel(row, { deltaY: 100 });
      expect(e.defaultPrevented).toBe(true);
      expect(row.scrollLeft).toBe(-100);
    });
  });
});

describe('SubTabs', () => {
  const sub = [{ key: 'a', label: 'One', count: 3 }, { key: 'b', label: 'Two' }];
  it('exposes the selected tab, badge and click', () => {
    const onChange = vi.fn();
    render(<SubTabs tabs={sub} value="a" onChange={onChange} label="Kinds" />);
    expect(screen.getByRole('tab', { name: /One/ }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('3').className).toBe('tab-badge');
    fireEvent.click(screen.getByRole('tab', { name: 'Two' }));
    expect(onChange).toHaveBeenCalledWith('b');
  });
  it('shares the row scroll behaviour', () => {
    render(<SubTabs tabs={sub} value="a" onChange={() => {}} label="Kinds" />);
    const row = screen.getByRole('tablist');
    size(row, { scrollWidth: 900, clientWidth: 300 });
    fireEvent.scroll(row);
    expect(row.hasAttribute('data-more-end')).toBe(true);
    expect(wheel(row, { deltaY: 50 }).defaultPrevented).toBe(true);
  });
});
