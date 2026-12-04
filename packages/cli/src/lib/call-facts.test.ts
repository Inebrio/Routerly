import { describe, it, expect } from 'vitest';
import { callFactsLines, requestFromTrace, type CallFactsRecord } from './call-facts.js';

const strip = (lines: string[]) => lines.map(l => l.replace(/\x1b\[[0-9;]*m/g, ''));

describe('callFactsLines (ROUT-1102)', () => {
  it('shows what the client asked, how it ended, and the subscription quota', () => {
    const rec: CallFactsRecord = {
      stopReason: 'tool_use',
      toolCalls: 2,
      billing: 'subscription',
      quota: [{ window: 'unified-5h', unit: 'percent', used: 25, limit: 100, resetsAt: '2026-12-04T12:00:00.000Z', readAt: '2026-12-04T11:00:00.000Z' }],
      trace: [{ message: 'request:received', details: { shape: 'anthropic', model: 'claude-opus-5-5', stream: true, messageCount: 3, toolCount: 2, estimatedInputTokens: 900, effort: 'high', maxOutputTokens: 4000 } }],
    };
    const text = strip(callFactsLines(rec)).join('\n');
    expect(text).toContain('client model: claude-opus-5-5  (anthropic, stream)');
    expect(text).toContain('effort asked: high');
    expect(text).toContain('max output tokens asked: 4000');
    expect(text).not.toContain('verbosity asked');
    expect(text).toContain('stop reason: tool_use');
    expect(text).toContain('tool calls: 2');
    expect(text).toContain('subscription');
    expect(text).toContain('unified-5h: 25 of 100 percent, resets 2026-12-04T12:00:00.000Z');
  });

  it('says when nothing was recorded, instead of inventing it', () => {
    const text = strip(callFactsLines({ trace: [] })).join('\n');
    expect(text).toContain('not recorded');
    expect(text).toContain('stop reason: not reported by the provider');
    expect(text).toContain('pay per use (or not recorded)');
  });

  it('subscription with no quota header says so', () => {
    const text = strip(callFactsLines({ billing: 'subscription' })).join('\n');
    expect(text).toContain('the provider sent no quota header on this call');
  });

  it('routing calls show their purpose', () => {
    const text = strip(callFactsLines({ purpose: 'decision' })).join('\n');
    expect(text).toContain('purpose: decision');
  });

  it('requestFromTrace reads only the request:received entry', () => {
    expect(requestFromTrace({ trace: [{ message: 'router:intake', details: { model: 'x' } }] })).toBeUndefined();
    expect(requestFromTrace({ trace: [{ message: 'request:received', details: { model: 'x' } }] })).toEqual({ model: 'x' });
  });
});
