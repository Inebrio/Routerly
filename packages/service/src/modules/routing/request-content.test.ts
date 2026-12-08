import { describe, it, expect } from 'vitest';
import { estimateInputTokens, estimateIsPartial, hasImage, imageCount, requestDigest, lastUserText, systemText, textOfContent } from './request-content.js';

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

describe('estimate: thinking counted, uncounted content marks it partial (ROUT-1297)', () => {
  const big = 'x'.repeat(4000);
  it('counts the text of thinking blocks', () => {
    expect(estimateInputTokens({ messages: [{ content: [{ type: 'thinking', thinking: big, signature: 'sig' }] }] })).toBe(1000);
    expect(estimateInputTokens({ messages: [{ content: [{ type: 'thinking', thinking: big }, { type: 'text', text: big }] }] })).toBe(2000);
  });
  it('a text-only request is not partial', () => {
    expect(estimateIsPartial({ messages: [{ content: 'hi' }, { content: [{ type: 'text', text: 'a' }, { type: 'thinking', thinking: 'b' }] }], system: 'sys' })).toBe(false);
  });
  it('an image, a document, a file or redacted thinking make it partial, also inside a tool_result or the system', () => {
    expect(estimateIsPartial({ messages: [{ content: [{ type: 'image', source: {} }] }] })).toBe(true);
    expect(estimateIsPartial({ messages: [{ content: [{ type: 'image_url', image_url: { url: 'x' } }] }] })).toBe(true);
    expect(estimateIsPartial({ messages: [{ content: [{ type: 'document', source: {} }] }] })).toBe(true);
    expect(estimateIsPartial({ messages: [{ content: [{ type: 'redacted_thinking', data: 'x' }] }] })).toBe(true);
    expect(estimateIsPartial({ messages: [{ content: [{ type: 'tool_result', content: [{ type: 'image', source: {} }] }] }] })).toBe(true);
    expect(estimateIsPartial({ messages: [], system: [{ type: 'document', source: {} }] })).toBe(true);
  });
});

describe('requestDigest', () => {
  const text = { messages: [{ role: 'user', content: '<system-reminder>x</system-reminder>ciao' }], tools: [{}] };
  const images = { messages: [{ role: 'user', content: [{ type: 'text', text: 'ciao' }, { type: 'image_url' }, { type: 'image' }] }], tools: [{}] };

  it('is the same text with and without images', () => {
    expect(requestDigest(text)).toBe('Request (1 messages, 1 tools):\nciao');
    expect(requestDigest(images)).toBe('Request (1 messages, 1 tools):\nciao');
  });

  it('cuts the text at 3000 characters', () => {
    expect(requestDigest({ messages: [{ role: 'user', content: 'a'.repeat(4000) }] })).toBe(`Request (1 messages, 0 tools):\n${'a'.repeat(3000)}`);
  });

  it('counts images apart', () => {
    expect([imageCount(text), imageCount(images)]).toEqual([0, 2]);
    expect([hasImage(text), hasImage(images)]).toEqual([false, true]);
  });
});

describe('hasTools (ROUT-1128)', () => {
  it('is true only for a non-empty tools array', async () => {
    const { hasTools } = await import('./request-content.js')
    expect(hasTools({ tools: [{ type: 'function' }] })).toBe(true)
    expect(hasTools({ tools: [] })).toBe(false)
    expect(hasTools({ tools: undefined })).toBe(false)
    expect(hasTools({})).toBe(false)
  })
})
