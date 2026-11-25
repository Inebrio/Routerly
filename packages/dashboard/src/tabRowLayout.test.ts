import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

// jsdom does no layout: guard the CSS that keeps the tab rows free of scrollbars and double lines (ROUT-860).
const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const rule = (sel: string) => css.match(new RegExp(`(?:^|\\n)${sel.replace(/[.[\]]/g, '\\$&')}\\s*{([^}]*)}`))?.[1] ?? '';

describe('tab rows', () => {
  it('draw the base line inside the row, with no negative margin', () => {
    expect(rule('.section-tabs')).toMatch(/box-shadow:\s*inset 0 -1px 0 var\(--border\)/);
    expect(rule('.section-tabs')).not.toMatch(/border-bottom/);
    expect(rule('.section-tab')).not.toMatch(/margin-bottom/);
  });
  it('hide the scrollbar on both axes for both rows', () => {
    expect(rule('.section-tabs')).toMatch(/overflow-y:\s*hidden/);
    expect(rule('.section-tabs')).toMatch(/scrollbar-width:\s*none/);
    expect(rule('.sub-tabs')).toMatch(/overflow-y:\s*hidden/);
    expect(rule('.sub-tabs')).toMatch(/scrollbar-width:\s*none/);
    expect(css).toMatch(/\.section-tabs::-webkit-scrollbar, \.sub-tabs::-webkit-scrollbar\s*{\s*display:\s*none/);
  });
  it('fade the side with more tabs, mirrored in RTL', () => {
    expect(css).toMatch(/\.section-tabs\[data-more-end\][^{]*{\s*--fade-end: 32px/);
    expect(css).toMatch(/\[dir="rtl"\] \.section-tabs[^{]*{\s*--fade-dir: to left/);
  });
  it('keep the active tab clear of the fade when it is scrolled into view (ROUT-867)', () => {
    expect(rule('.section-tabs, .sub-tabs')).toMatch(/scroll-padding-inline:\s*40px/);
  });
  it('leave the header line to the tab row in both light theme blocks', () => {
    expect(css).toMatch(/\[data-theme="light"\] \.page-header:has\(\.section-tabs\)\s*{[^}]*border-bottom: none/);
    expect(css).toMatch(/:root:not\(\[data-theme="dark"\]\):not\(\[data-theme="light"\]\) \.page-header:has\(\.section-tabs\)\s*{[^}]*border-bottom: none/);
  });
  it('keep action cells as real table cells', () => {
    expect(rule('.cell-actions')).toMatch(/text-align:\s*end/);
    expect(rule('.cell-actions')).not.toMatch(/display/);
  });
});
