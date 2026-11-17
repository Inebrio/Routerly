import { describe, it, expect } from 'vitest';
import { estimateInputTokens, hasImage, lastUserText, systemText, textOfContent } from './request-content.js';

const big = 'x'.repeat(4000);

describe('request-content (chat e Anthropic)', () => {
  it('stima conta system, tools, tool_use e tool_result', () => {
    expect(estimateInputTokens({ messages: [{ content: 'abcd' }] })).toBe(1);
    expect(estimateInputTokens({ messages: [], system: big })).toBe(1000);
    expect(estimateInputTokens({ messages: [], system: [{ type: 'text', text: big }] })).toBe(1000);
    expect(estimateInputTokens({ messages: [], tools: [{ name: 't', description: big }] })).toBeGreaterThan(1000);
    expect(estimateInputTokens({ messages: [{ content: [{ type: 'tool_result', content: big }] }] })).toBe(1000);
    expect(estimateInputTokens({ messages: [{ content: [{ type: 'tool_result', content: [{ type: 'text', text: big }] }] }] })).toBe(1000);
    expect(estimateInputTokens({ messages: [{ content: [{ type: 'tool_use', input: { a: big } }] }] })).toBeGreaterThan(1000);
  });
  it('hasImage riconosce image e image_url', () => {
    expect(hasImage({ messages: [{ content: [{ type: 'image', source: {} }] }] })).toBe(true);
    expect(hasImage({ messages: [{ content: [{ type: 'image_url' }] }] })).toBe(true);
    expect(hasImage({ messages: [{ content: 'ciao' }, { content: [{ type: 'text', text: 'a' }] }] })).toBe(false);
  });
  it('lastUserText usa ultimo user con testo, anche dietro blocchi tool_result', () => {
    const r = { messages: [
      { role: 'user', content: [{ type: 'text', text: 'scrivi codice' }] },
      { role: 'assistant', content: [{ type: 'tool_use', input: {} }] },
      { role: 'user', content: [{ type: 'tool_result', content: 'out' }] },
    ] };
    expect(lastUserText(r)).toBe('scrivi codice');
    expect(lastUserText({ messages: [{ role: 'user', content: 'ciao' }] })).toBe('ciao');
    expect(lastUserText({})).toBe('');
  });
  it('systemText legge campo system o messaggio system', () => {
    expect(systemText({ system: [{ type: 'text', text: 'A' }, { type: 'text', text: 'B' }] })).toBe('A B');
    expect(systemText({ messages: [{ role: 'system', content: 'S' }] })).toBe('S');
    expect(systemText({})).toBe('');
    expect(textOfContent(undefined)).toBe('');
  });
});
