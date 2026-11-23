import { describe, it, expect } from 'vitest';
import { usesCompletionTokens, isReasoningModel, supportsVerbosity } from './openai-models.js';

describe('openai-models', () => {
  it.each(['o1', 'o3-mini', 'gpt-5', 'gpt-5.2', 'gpt-6-luna', 'gpt-6.1-sol', 'gpt-10-x'])('%s uses max_completion_tokens', (id) => {
    expect(usesCompletionTokens(id)).toBe(true);
  });
  it.each(['gpt-4o', 'gpt-4.1', 'gpt-4.1-nano', 'gpt-3.5-turbo', 'text-embedding-3-small'])('%s keeps max_tokens', (id) => {
    expect(usesCompletionTokens(id)).toBe(false);
  });
  it('reasoning/verbosity follow generation, excluding -chat', () => {
    for (const id of ['o3', 'gpt-5-mini', 'gpt-6-luna', 'gpt-6.1-sol']) expect(isReasoningModel(id)).toBe(true);
    for (const id of ['gpt-4o', 'gpt-5-chat-latest', 'gpt-6-chat']) expect(isReasoningModel(id)).toBe(false);
    expect(supportsVerbosity('gpt-6-luna')).toBe(true);
    expect(supportsVerbosity('gpt-5-chat-latest')).toBe(false);
    expect(supportsVerbosity('o3')).toBe(false);
  });
});

import { modelKind, isUsableKind } from './model-kind.js';

describe('chat-latest alias and modelKind (ROUT-862)', () => {
  it('chat-latest aliases use max_completion_tokens', () => {
    expect(usesCompletionTokens('chat-latest')).toBe(true);
    expect(usesCompletionTokens('gpt-4o-chat-latest')).toBe(true);
  });
  it.each([
    ['gpt-realtime-2.1-mini', 'realtime'], ['gpt-live-1', 'realtime'], ['gpt-realtime-whisper', 'realtime'],
    ['gpt-audio-1.5', 'audio'], ['gpt-4o-audio-preview', 'audio'], ['tts-1-hd', 'speech'], ['gpt-4o-mini-tts', 'speech'],
    ['whisper-1', 'transcription'], ['gpt-4o-transcribe', 'transcription'], ['gpt-image-1', 'image'], ['chatgpt-image-latest', 'image'],
    ['omni-moderation-latest', 'moderation'], ['gpt-5-pro', 'responses_only'], ['gpt-5.5-pro-2026-01-01', 'responses_only'],
    ['o3-pro', 'responses_only'], ['gpt-5.3-codex', 'responses_only'], ['text-embedding-3-small', 'embedding'],
    ['gpt-5', 'chat'], ['gpt-4o', 'chat'], ['o3', 'chat'], ['chatgpt-4o-latest', 'chat'], ['gpt-5-chat-latest', 'chat'],
    ['claude-sonnet-4-5', 'chat'], ['gemini-2.5-flash', 'chat'], ['models/gemini-2.5-pro', 'chat'],
    ['gemini-embedding-001', 'embedding'], ['gemini-2.5-flash-preview-tts', 'speech'],
    ['o4-mini-deep-research', 'responses_only'], ['computer-use-preview', 'responses_only'],
    ['my-finetune', 'unknown'], ['ollama-local-x', 'unknown'],
  ] as const)('%s -> %s', (id, kind) => {
    expect(modelKind({ id })).toBe(kind);
  });
  it('capabilities and provider methods win over the id', () => {
    expect(modelKind({ id: 'x', capabilities: { embedding: true } })).toBe('embedding');
    expect(modelKind({ id: 'x', capabilities: { decision: true } })).toBe('decision');
    expect(modelKind({ id: 'models/gemini-x', methods: ['generateContent'] })).toBe('chat');
    expect(modelKind({ id: 'models/imagen-3', methods: ['predict'] })).toBe('image');
  });
  it('unknown counts as usable, realtime does not', () => {
    expect(isUsableKind('unknown')).toBe(true);
    expect(isUsableKind('realtime')).toBe(false);
    expect(isUsableKind('responses_only')).toBe(false);
  });
});
