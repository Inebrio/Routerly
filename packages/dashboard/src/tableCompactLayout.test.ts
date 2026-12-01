import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

// jsdom does no layout: guard the CSS that keeps table-compact inside its card (ROUT-471).
const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8');

describe('table-compact cell padding', () => {
  it('sets dense horizontal padding on compact cells', () => {
    expect(css).toMatch(/table\.table-compact thead th,\s*table\.table-compact tbody td\s*{\s*padding-inline:\s*6px/);
  });

  it('theme overrides of table cells never set horizontal padding (they would beat table-compact in Auto)', () => {
    const themed = css.match(/[^{}]*\[data-theme="(?:light|dark)"\][^{}]*(?:thead th|tbody td)\s*{[^}]*}/g) ?? [];
    expect(themed.length).toBeGreaterThan(0);
    for (const rule of themed) expect(rule).not.toMatch(/padding(?:-inline|-left|-right)?\s*:/);
  });
});
