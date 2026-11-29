import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';

import { ProviderLogo } from './ProviderLogo';

describe('ProviderLogo', () => {
  it('draws OmniRoute with its own glyph and colour, decorative (the name sits next to it)', () => {
    const { container } = render(<ProviderLogo id="omniroute" label="OmniRoute" />);
    const svg = container.querySelector('svg')!;
    expect(svg.getAttribute('aria-hidden')).toBe('true');
    expect(svg.querySelector('rect')!.getAttribute('fill')).toBe('#d8455a');
    expect(svg.querySelectorAll('circle').length).toBe(7);
    expect(svg.querySelector('text')).toBeNull();
  });

  it('shares the OpenAI glyph with the client logos', () => {
    const { container } = render(<ProviderLogo id="openai" label="OpenAI" />);
    expect(container.querySelector('path')!.getAttribute('d')).toContain('M22.2819 9.8211');
  });

  it('gives a provider without a glyph a monogram on a stable colour, never an invented mark', () => {
    const a = render(<ProviderLogo id="mistral" label="Mistral AI" />).container;
    const b = render(<ProviderLogo id="mistral" label="Mistral AI" />).container;
    expect(a.querySelector('text')!.textContent).toBe('MA');
    expect(a.querySelector('rect')!.getAttribute('fill')).toBe(b.querySelector('rect')!.getAttribute('fill'));
    expect(render(<ProviderLogo id="ollama" label="Ollama" />).container.querySelector('text')!.textContent).toBe('OL');
  });
});
