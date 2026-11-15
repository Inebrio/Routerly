import { describe, it, expect } from 'vitest';
import { stripJsonFence, JsonFenceStripper } from './json-fence.js';

describe('stripJsonFence', () => {
  it('removes a wrapping fence', () => {
    expect(stripJsonFence('```json\n{"a": 1}\n```')).toBe('{"a": 1}');
    expect(stripJsonFence('```\n{"a": 1}\n```\n')).toBe('{"a": 1}');
  });
  it('leaves other text unchanged', () => {
    expect(stripJsonFence('{"a": 1}')).toBe('{"a": 1}');
    expect(stripJsonFence('Here:\n```json\n{"a":1}\n```')).toBe('Here:\n```json\n{"a":1}\n```');
    expect(stripJsonFence('```json\n{"a":1}')).toBe('```json\n{"a":1}');
  });
});

function run(chunks: string[]): string {
  const s = new JsonFenceStripper();
  return chunks.map((c) => s.push(c)).join('') + s.end();
}

describe('JsonFenceStripper', () => {
  const full = '```json\n{"a": 1, "b": "x"}\n```';
  it('strips the fence however the stream is split', () => {
    expect(run([full])).toBe('{"a": 1, "b": "x"}');
    expect(run(full.split(''))).toBe('{"a": 1, "b": "x"}');
    expect(run(['``', '`js', 'on\n{"a"', ': 1}\n', '``', '`'])).toBe('{"a": 1}');
  });
  it('passes plain JSON and short text through', () => {
    expect(run(['{"a"', ': 1}'])).toBe('{"a": 1}');
    expect(run(['{}'])).toBe('{}');
    expect(run([])).toBe('');
  });
  it('keeps text that merely contains a fence later', () => {
    expect(run(['Sure:\n', '```json\n{}\n```'])).toBe('Sure:\n```json\n{}\n```');
  });
});
