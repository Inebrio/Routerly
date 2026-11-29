import { describe, it, expect } from 'vitest';
import { protocolError, protocolForUrl, upstreamErrorBody, upstreamErrorBodyFor, upstreamErrorText, retryAfterHeaders } from './protocol-errors.js';

describe('protocol-errors', () => {
  it('retryAfterHeaders keeps only retry-after headers, from record or Headers', () => {
    expect(retryAfterHeaders({ 'Retry-After': '5', 'retry-after-ms': '200', 'x-a': '1' })).toEqual({ 'retry-after': '5', 'retry-after-ms': '200' });
    expect(retryAfterHeaders(new Headers({ 'retry-after': '9', 'x-a': '1' }))).toEqual({ 'retry-after': '9' });
    expect(retryAfterHeaders({ 'x-a': '1' })).toBeUndefined();
    expect(retryAfterHeaders(undefined)).toBeUndefined();
  });
  it('picks protocol by url', () => {
    expect(protocolForUrl('/v1/messages?x=1')).toBe('anthropic');
    expect(protocolForUrl('/v1/chat/completions')).toBe('openai');
  });
  it('shapes openai', () => {
    expect(protocolError('openai', 401, 'm', 'invalid_api_key')).toEqual({
      error: { message: 'm', type: 'invalid_request_error', param: null, code: 'invalid_api_key' },
    });
  });
  it('shapes anthropic', () => {
    expect(protocolError('anthropic', 401, 'm')).toEqual({
      type: 'error', error: { type: 'authentication_error', message: 'm' },
    });
  });
  it('keeps an upstream body already in the client protocol shape', () => {
    const b = { error: { message: 'bad key', type: 'invalid_request_error', param: null, code: 'invalid_api_key' } };
    expect(upstreamErrorBody('openai', 401, b)).toBe(b);
    const a = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } };
    expect(upstreamErrorBody('anthropic', 401, a)).toBe(a);
  });
  it('rebuilds an upstream body of the other protocol keeping the provider message', () => {
    const a = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } };
    expect(upstreamErrorBody('openai', 401, a)).toEqual(protocolError('openai', 401, 'invalid x-api-key'));
    expect(upstreamErrorBody('anthropic', 403, { error: { message: 'nope' } })).toEqual(protocolError('anthropic', 403, 'nope'));
    expect(upstreamErrorBody('openai', 403, undefined)).toEqual(protocolError('openai', 403, 'Upstream provider returned HTTP 403 with no error body'));
    expect(upstreamErrorBody('anthropic', 401, undefined)).toEqual(protocolError('anthropic', 401, 'Upstream provider returned HTTP 401 with no error body'));
  });
  it('wraps the flat inner error object the OpenAI SDK exposes', () => {
    const inner = { message: 'Incorrect API key', type: 'invalid_request_error', param: null, code: 'invalid_api_key' };
    expect(upstreamErrorBody('openai', 401, inner)).toEqual({ error: inner });
  });
  it('keeps the provider text of a flat OAuth2 error body (Vertex token exchange)', () => {
    const g = { error: 'invalid_grant', error_description: 'Invalid grant: account not found' };
    expect(upstreamErrorBody('openai', 400, g)).toEqual(protocolError('openai', 400, g.error_description, 'invalid_grant'));
    expect(upstreamErrorBody('anthropic', 400, g)).toEqual(protocolError('anthropic', 400, g.error_description));
    expect(upstreamErrorBody('openai', 401, { error: 'invalid_client' })).toEqual(protocolError('openai', 401, 'invalid_client', 'invalid_client'));
  });
  it('keeps the provider text of a {detail} body (ChatGPT backend)', () => {
    const d = { detail: 'Could not parse your authentication token.' };
    expect(upstreamErrorBody('openai', 401, d)).toEqual(protocolError('openai', 401, d.detail));
    expect(upstreamErrorBody('anthropic', 401, d)).toEqual(protocolError('anthropic', 401, d.detail));
  });

  it('upstreamErrorText gives status and provider text, even without a body', () => {
    expect(upstreamErrorText(500, { error: { message: 'boom' } })).toBe('500 boom');
    expect(upstreamErrorText(500, { error: { message: 'boom. ' } })).toBe('500 boom');
    expect(upstreamErrorText(502, undefined)).toBe('502 Upstream provider returned HTTP 502 with no error body');
  });
});

describe('upstreamErrorBodyFor (ROUT-935)', () => {
  it('names the connection on a 401 of an OAuth model, in the client protocol', () => {
    const body = upstreamErrorBodyFor('anthropic', { connectionLabel: 'Claude Max' }, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }) as any
    expect(body.type).toBe('error')
    expect(body.error.message).toBe('The OAuth token of connection "Claude Max" is invalid or expired. Reconnect the account or save a new token.')
  })

  it('does not mention a token to save on a github-copilot connection (ROUT-655)', () => {
    const body = upstreamErrorBodyFor('openai', { provider: 'github-copilot', connectionLabel: 'Work' }, 401, {}) as any
    expect(body.error.message).toBe('The OAuth token of connection "Work" is invalid or expired. Reconnect the account.')
  })

  it('keeps the provider text for a 401 of an API-key model and for other statuses of OAuth models', () => {
    const raw = { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }
    expect(upstreamErrorBodyFor('anthropic', undefined, 401, raw)).toEqual(upstreamErrorBody('anthropic', 401, raw))
    expect(upstreamErrorBodyFor('anthropic', { connectionLabel: 'Claude Max' }, 429, raw)).toEqual(upstreamErrorBody('anthropic', 429, raw))
  })

  it('still names the connection when the 401 has no body', () => {
    const body = upstreamErrorBodyFor('openai', { connectionLabel: 'Codex' }, 401, undefined) as any
    expect(body.error.message).toContain('"Codex"')
  })
})
