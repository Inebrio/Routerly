import { describe, it, expect, vi } from 'vitest';
import type { GuardrailConfig, RouterConfig, TraceEntry } from '@routerly/shared';
import { checkRequest, requestRefusal, type Refusal } from './request-check.js';

const rules: GuardrailConfig = {
  rules: [{ type: 'regex', target: 'request', block: true, config: { patterns: ['ZEBRAFISH'] }, enabled: true }],
};
const router = { id: 'r1', name: 'r', tokens: [], members: [], models: [], guardrails: rules } as unknown as RouterConfig;

const text = async (refusal: Refusal): Promise<string> => {
  if (!refusal.stream) throw new Error('not a stream');
  let out = '';
  for await (const line of refusal.events) out += line;
  return out;
};
const base = { id: 'x', model: 'm', request: {}, message: 'blocked here' };

describe('checkRequest', () => {
  it('traces what was evaluated and what triggered, and gives the block message', async () => {
    const entries: TraceEntry[] = [];
    const result = await checkRequest({
      segments: [{ role: 'user', text: 'a ZEBRAFISH', fresh: true, message: 0 }],
      guardrails: rules,
      pctx: { routerId: 'r1', router, emit: (e) => entries.push(e) },
      log: { warn: vi.fn(), error: vi.fn() } as never,
    });
    expect(result).toMatchObject({ block: true, message: 'This request was blocked by content guardrails.' });
    expect(result.triggered).toBeTruthy();
    expect(entries.map((e) => e.message)).toEqual(['guardrail:evaluated', 'guardrail:triggered']);
  });

  it('judges the masked text', async () => {
    const result = await checkRequest({
      segments: [{ role: 'user', text: 'mail ZEBRAFISH@example.com', fresh: true, message: 0 }],
      piiLayers: [{ entities: ['EMAIL'] }],
      guardrails: rules,
      pctx: { routerId: 'r1', router },
    });
    expect(result.triggered).toBeFalsy();
  });
});

describe('requestRefusal', () => {
  it('chat: an empty content_filter completion, or one chunk and [DONE]', async () => {
    const json = requestRefusal({ ...base, endpoint: '/v1/chat/completions', stream: false });
    expect(json).toMatchObject({ status: 200, stream: false, body: { object: 'chat.completion', choices: [{ finish_reason: 'content_filter' }] } });
    const sse = await text(requestRefusal({ ...base, endpoint: '/v1/chat/completions', stream: true }));
    expect(sse).toContain('"finish_reason":"content_filter"');
    expect(sse.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('messages: a refusal message, or the Anthropic event sequence', async () => {
    expect(requestRefusal({ ...base, endpoint: '/v1/messages', stream: false })).toMatchObject({ status: 200, body: { type: 'message', stop_reason: 'refusal' } });
    const sse = await text(requestRefusal({ ...base, endpoint: '/v1/messages', stream: true }));
    expect(sse).toContain('event: message_start');
    expect(sse).toContain('"stop_reason":"refusal"');
    expect(sse).toContain('event: message_stop');
  });

  it('responses: an incomplete response, or typed events without [DONE]', async () => {
    expect(requestRefusal({ ...base, endpoint: '/v1/responses', stream: false })).toMatchObject({ body: { object: 'response', status: 'incomplete', incomplete_details: { reason: 'content_filter' } } });
    const sse = await text(requestRefusal({ ...base, endpoint: '/v1/responses', stream: true }));
    expect(sse).toContain('event: response.completed');
    expect(sse).toContain('"reason":"content_filter"');
    expect(sse).not.toContain('[DONE]');
  });

  it('completions: an empty text_completion, or one chunk and [DONE]', async () => {
    expect(requestRefusal({ ...base, endpoint: '/v1/completions', stream: false })).toMatchObject({ body: { object: 'text_completion', choices: [{ text: '', finish_reason: 'content_filter' }], usage: { total_tokens: 0 } } });
    const sse = await text(requestRefusal({ ...base, endpoint: '/v1/completions', stream: true }));
    expect(sse).toContain('"object":"text_completion"');
    expect(sse.endsWith('data: [DONE]\n\n')).toBe(true);
  });

  it('every other path: a 400 content_filter in the protocol of the path, never a stream', () => {
    expect(requestRefusal({ ...base, endpoint: '/v1/embeddings', stream: true })).toMatchObject({ status: 400, stream: false, body: { error: { code: 'content_filter', message: 'blocked here' } } });
    expect(requestRefusal({ ...base, endpoint: '/v1/messages/count_tokens', stream: false })).toMatchObject({ status: 400, body: { type: 'error', error: { type: 'invalid_request_error', message: 'content_filter: blocked here' } } });
    expect(requestRefusal({ ...base, endpoint: '/v1/chat/completions/', stream: false })).toMatchObject({ status: 400 });
  });
});
