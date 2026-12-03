// Single source of truth for OpenAI model-family rules. Open-ended on purpose:
// gpt-5, gpt-6, gpt-10… share the reasoning-era API, so no regex edit per generation.

const GPT_GEN = /^gpt-(\d+)/;

function generation(id: string): number | null {
  const m = GPT_GEN.exec(id);
  return m ? Number(m[1]) : null;
}

/** gpt-5 and later, o-series and the `chat-latest` aliases: reject max_tokens, need max_completion_tokens. */
export function usesCompletionTokens(id: string): boolean {
  const g = generation(id);
  return /^o\d/.test(id) || (g !== null && g >= 5) || /(^|-)chat-latest$/.test(id);
}

/** Reasoning-capable (accepts reasoning_effort): o-series and gpt-5+ except *-chat. */
export function isReasoningModel(id: string): boolean {
  const g = generation(id);
  return /^o\d/.test(id) || (g !== null && g >= 5 && !/^gpt-\d+[\w.-]*-chat/.test(id));
}

/** Accepts the verbosity parameter: gpt-5+ except *-chat. */
export function supportsVerbosity(id: string): boolean {
  const g = generation(id);
  return g !== null && g >= 5 && !/-chat/.test(id);
}
