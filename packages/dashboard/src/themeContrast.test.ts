import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, it, expect } from 'vitest';

// Contrast of the informative text tokens on the surfaces they sit on (RLY-641), read from the CSS itself.
const css = readFileSync(resolve(__dirname, 'index.css'), 'utf8');
const trace = readFileSync(resolve(__dirname, 'components/TraceEntryRenderer.tsx'), 'utf8');

type Rgba = [number, number, number, number];

function parse(color: string): Rgba {
  const hex = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(color);
  if (hex) {
    const [r, g, b] = [0, 2, 4].map(i => parseInt(hex[1]!.slice(i, i + 2), 16)) as [number, number, number];
    return [r, g, b, hex[2] ? parseInt(hex[2], 16) / 255 : 1];
  }
  const rgb = /^rgba?\(([^)]+)\)$/.exec(color);
  if (!rgb) throw new Error(`unreadable colour ${color}`);
  const [r, g, b, a = 1] = rgb[1]!.split(',').map(Number) as [number, number, number, number?];
  return [r, g, b, a];
}

/** Paints the layers in order on an opaque base. */
function over(base: string, ...layers: string[]): Rgba {
  return layers.map(parse).reduce<Rgba>(
    (under, [r, g, b, a]) => [r * a + under[0] * (1 - a), g * a + under[1] * (1 - a), b * a + under[2] * (1 - a), 1],
    parse(base),
  );
}

function luminance([r, g, b]: Rgba): number {
  const [x, y, z] = [r, g, b].map(v => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * x + 0.7152 * y + 0.0722 * z;
}

function ratio(text: string, background: Rgba): number {
  const [hi, lo] = [luminance(parse(text)), luminance(background)].sort((a, b) => b - a) as [number, number];
  return (hi + 0.05) / (lo + 0.05);
}

/** Tokens of the block that opens with `selector` (dark `:root`, or the light theme). */
function tokens(selector: string): (name: string) => string {
  const start = css.indexOf(`${selector} {`);
  const block = css.slice(start, css.indexOf('\n}', start));
  return name => {
    const value = new RegExp(`${name}:\\s*([^;]+);`).exec(block)?.[1]?.trim();
    if (!value) throw new Error(`${name} missing in ${selector}`);
    return value;
  };
}

const dark = tokens(':root');
const light = tokens('[data-theme="light"]');
const darkBases = ['--bg-base', '--bg-surface', '--bg-elevated'].map(dark);
const cards = ['--bg-glass', '--bg-card'].map(dark);
// Every colour a trace box is tinted with (`<Box color=…>` paints it at alpha 0x14).
const boxColors = [...new Set([
  ...[...trace.matchAll(/<Box color="(#[0-9a-f]{6})"/g)].map(m => m[1]!),
  ...[...trace.matchAll(/const color = \w+ \? '(#[0-9a-f]{6})' : '(#[0-9a-f]{6})';/g)].flatMap(m => [m[1]!, m[2]!]),
])];
const guardrailBox = 'rgba(251,146,60,0.07)';

describe('dark theme: muted text reads on every surface', () => {
  const muted = dark('--text-muted');

  it('reaches 4.5:1 on the plain surfaces, cards and active rows', () => {
    for (const base of darkBases) {
      for (const layers of [[], ...cards.map(c => [c]), [dark('--surface-active')], ...cards.map(c => [c, dark('--surface-active')])]) {
        expect(ratio(muted, over(base, ...layers))).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('reaches 4.5:1 on the tinted trace boxes', () => {
    expect(boxColors.length).toBeGreaterThan(5);
    for (const base of darkBases) {
      for (const card of cards) {
        for (const color of [...boxColors.map(c => `${c}14`), guardrailBox]) {
          expect(ratio(muted, over(base, card, color)), `${color} on ${base}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });
});

describe('warning text of a skipped guardrail rule', () => {
  it('reaches 4.5:1 in the dark theme, on the guardrail box', () => {
    for (const base of darkBases) {
      for (const card of cards) {
        // The row, then the row with a pill on it (both painted with --warning-bg).
        for (const layers of [[dark('--warning-bg')], [dark('--warning-bg'), dark('--warning-bg')]]) {
          expect(ratio(dark('--warning-text'), over(base, card, guardrailBox, ...layers))).toBeGreaterThanOrEqual(4.5);
        }
      }
    }
  });

  it('reaches 4.5:1 in the light theme', () => {
    expect(ratio(light('--warning-text'), over(light('--warning-bg')))).toBeGreaterThanOrEqual(4.5);
  });
});

describe('value of a locked select', () => {
  it('still reads at 4.5:1 in the dark theme, faded like a disabled input', () => {
    // opacity 0.6 blends both the text and the control's background with what is under it.
    for (const under of darkBases) {
      const faded = (color: string) => over(under, `${color}99`);
      const [r, g, b] = faded(dark('--text-primary'));
      const hex = `#${[r, g, b].map(v => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
      expect(ratio(hex, faded(dark('--bg-elevated')))).toBeGreaterThanOrEqual(4.5);
    }
  });
});

describe('muted text is never faded with opacity', () => {
  it('outside disabled controls', () => {
    const faded = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{([^{}]*)\}/g)]
      .filter(([, , body]) => /(^|[;\s])color:\s*var\(--text-muted\)/.test(body!) && /(^|[;\s])opacity:\s*0?\.\d/.test(body!))
      .map(([, selector]) => selector!.trim())
      .filter(selector => !/:disabled|\[aria-disabled|\.is-disabled/.test(selector));
    expect(faded).toEqual([]);
  });

  it('keeps section descriptions at full opacity', () => {
    expect(/\.section-desc \{[^}]*\}/.exec(css)?.[0]).not.toContain('opacity');
  });
});
