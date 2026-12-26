import { describe, it, expect } from 'vitest';
import { FORWARDED_FORMATS, forwardedFormat } from './forwarded-formats.js';
import { requestTypeFromPath } from './types/usage.js';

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
