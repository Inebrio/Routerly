import { describe, it, expect } from 'vitest';
import { FORWARDED_FORMATS, forwardedFormat, isForwardedPathAlias } from './forwarded-formats.js';
import { requestTypeFromPath } from './types/usage.js';

describe('isForwardedPathAlias', () => {
  it.each([
    '/chat/completions',
    '/v1beta/openai/chat/completions',
    '/openai/deployments/x/chat/completions',
    '/completions',
    '/v1/completions/',
    '//v1/completions',
    '//completions',
    '/\\completions',
    '/v1/%63ompletions',
    '/v1/%2563ompletions',
    '/v1/x/../completions',
    '/v1/completions%2F.',
    '/v1/x/%2e%2e%2Fcompletions',
    '/v1/x/%252e%252e/completions',
    '/V1/Completions',
    '/v1/completions;a=b',
    '/v1/x/..;/completions',
    '/v1/completions.',
    '/v1/completions%20',
    '/v1/completions%00',
    '/v1/completions%23x',
    '/v1/completions%3Fx',
    '/v2/rerank',
    '/anthropic/v1/messages',
    '/v1/responses',
    '/proxy/embeddings',
    '/v1/%FF',
    '/v1/%zz',
    '/v1/%25252541',
  ])('%s is another address of a readable format', (path) => {
    expect(isForwardedPathAlias(path)).toBe(true);
  });

  it.each([
    ...FORWARDED_FORMATS.map((f) => f.path),
    '/v1/files',
    '/v1/files/100%25',
    '/v1/batches',
    '/v1/complete',
    '/v1/chat/completions/id',
    '/v1/images/variations',
    '/v1beta/models/gemini-pro:generateContent',
    '/v2/chat',
    '/model/x/converse',
    '/v1/completions/../files',
  ])('%s is not', (path) => {
    expect(isForwardedPathAlias(path)).toBe(false);
  });
});

describe('forwardedFormat', () => {
  it('finds a listed path by its exact spelling', () => {
    expect(forwardedFormat('POST', '/v1/completions')?.request.map((f) => f.name)).toEqual(['prompt', 'suffix']);
  });

  it.each([
    ['GET', '/v1/completions'],
    ['POST', '/v1/completions/'],
    ['POST', '//v1/completions'],
    ['POST', '/V1/Completions'],
    ['POST', '/v1/%63ompletions'],
    ['POST', '/v1/images/variations'],
    ['POST', '/v1/files'],
  ])('does not match %s %s', (method, path) => {
    expect(forwardedFormat(method, path)).toBeUndefined();
  });

  // What is measured is decided by requestTypeFromPath: this pins the two tables together.
  it('agrees with the request types', () => {
    const types = Object.fromEntries(FORWARDED_FORMATS.map((f) => [f.path, requestTypeFromPath(f.path)]));
    expect(types).toEqual({
      '/v1/completions': 'completion',
      '/v1/embeddings': 'embedding',
      '/v1/rerank': 'rerank',
      '/v1/moderations': undefined,
      '/v1/responses/compact': 'chat',
      '/v1/images/generations': 'image',
      '/v1/images/edits': 'image',
      '/v1/audio/speech': 'audio',
      '/v1/audio/transcriptions': 'audio',
      '/v1/audio/translations': 'audio',
    });
  });
});
