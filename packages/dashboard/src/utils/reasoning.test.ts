import { describe, it, expect } from 'vitest';
import { reasoningField, splitThink } from './reasoning';

describe('reasoningField', () => {
  it('reads the field of any endpoint, none when absent or empty', () => {
    expect(reasoningField({ reasoning_content: 'a' })).toBe('a');
    expect(reasoningField({ reasoning: 'b' })).toBe('b');
    expect(reasoningField({ thinking: 'c' })).toBe('c');
    expect(reasoningField({ reasoning_content: '', content: 'x' })).toBe('');
    expect(reasoningField(undefined)).toBe('');
  });
});

describe('splitThink', () => {
  it('separates a closed leading tag from the answer', () => {
    expect(splitThink('<think>why\nso</think>\n\nAnswer')).toEqual({ thinking: 'why\nso', content: 'Answer' });
  });
  it('an unclosed tag is all reasoning so far', () => {
    expect(splitThink('<think>still thinking')).toEqual({ thinking: 'still thinking', content: '' });
    expect(splitThink('<think>')).toEqual({ thinking: '', content: '' });
  });
  it('no tag or a tag later in the text: unchanged', () => {
    expect(splitThink('plain')).toEqual({ thinking: '', content: 'plain' });
    expect(splitThink('a <think>x</think>')).toEqual({ thinking: '', content: 'a <think>x</think>' });
  });
});
