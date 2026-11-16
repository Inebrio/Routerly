import { describe, it, expect } from 'vitest';
import { usesCompletionTokens, isReasoningModel, supportsVerbosity, toolsNeedNoneEffort } from './openai-models.js';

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
  it('toolsNeedNoneEffort: gpt-5.6+ and gpt-6+ only', () => {
    for (const id of ['gpt-5.6-terra', 'gpt-5.9', 'gpt-6-sol', 'gpt-10']) expect(toolsNeedNoneEffort(id)).toBe(true);
    for (const id of ['gpt-5', 'gpt-5.2', 'gpt-4o', 'o3']) expect(toolsNeedNoneEffort(id)).toBe(false);
  });
});
