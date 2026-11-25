import { describe, it, expect } from 'vitest';
import { buildExample, EXAMPLE_LANGUAGES, EXAMPLE_VARIANTS, EXAMPLE_PLACEHOLDER_TOKEN } from './examples.js';
import { AUTO_MODEL } from './registry.js';

const base = { baseUrl: 'http://gw:3000/', routerName: 'Demo' };

describe('buildExample', () => {
  for (const lang of EXAMPLE_LANGUAGES) for (const variant of EXAMPLE_VARIANTS) {
    it(`${lang.id}/${variant}: endpoint, model, placeholder token`, () => {
      const code = buildExample(lang.id, variant, base);
      expect(code).toContain('http://gw:3000/v1');
      expect(code).not.toContain('3000//');
      expect(code).toContain(AUTO_MODEL);
      expect(code).toContain(EXAMPLE_PLACEHOLDER_TOKEN);
      expect(code).toContain('Router: Demo');
      if (variant === 'tools') expect(code).toContain('get_weather');
      else expect(code).not.toContain('get_weather');
    });
  }

  it('streaming differs from simple and asks for a stream', () => {
    expect(buildExample('curl', 'streaming', base)).toContain('curl -N');
    expect(buildExample('curl', 'streaming', base)).toContain('"stream":true');
    expect(buildExample('python', 'streaming', base)).toContain('stream=True');
    expect(buildExample('go', 'streaming', base)).toContain('bufio');
    expect(buildExample('go', 'simple', base)).not.toContain('bufio');
  });

  it('no router: generic header, no name', () => {
    const code = buildExample('python', 'simple', { baseUrl: 'http://x' });
    expect(code).toContain('one of your router tokens');
    expect(code).not.toContain('Router:');
  });

  it('php starts with the opening tag', () => {
    expect(buildExample('php', 'simple', base).startsWith('<?php\n// Router: Demo')).toBe(true);
  });

  it('curl body is valid JSON', () => {
    const code = buildExample('curl', 'tools', base);
    const json = code.match(/-d '(.*)'$/m)![1]!;
    expect(JSON.parse(json).tools[0].function.name).toBe('get_weather');
  });
});
