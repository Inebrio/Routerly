import { isReasoningModel as isReasoningModelId, type ChatCompletionResponse, type ModelConfig } from '@routerly/shared';

// The one place for the calls Routerly makes to a model on its own (judges, routing and call
// configuration, decisions, response rewrite, compaction summary): how large the output cap is and
// when an answer was cut at it. Client requests are never touched (wire transparency).

/**
 * Output budget a model may spend on hidden reasoning before the visible text. Every model gets it:
 * their names do not tell which ones reason (at 300 tokens gpt-5-nano and gemini-3.5-flash cut a
 * verdict short). The cap is a ceiling: a model that does not reason still answers in a few tokens.
 */
const REASONING_HEADROOM_TOKENS = 2000;

/** The output cap of an internal call whose visible answer needs `answerTokens`. */
export function outputBudget(answerTokens: number): number {
  return answerTokens + REASONING_HEADROOM_TOKENS;
}

/** True when the provider stopped the answer at the output cap: it is never used as a complete one. */
export function isTruncated(response: ChatCompletionResponse): boolean {
  return response.choices?.[0]?.finish_reason === 'length';
}

/** The model name the provider sees: the upstream id, else the id without the provider prefix. */
export function upstreamName(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): string {
  return model.upstreamModelId || model.id.split('/').slice(1).join('/') || model.id;
}

/** o-series and gpt-5 and later (except *-chat): the shared OpenAI model rules, for the parameters those models refuse. */
export function isReasoningModel(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): boolean {
  return isReasoningModelId(upstreamName(model));
}

// Temperature 0 for internal scoring calls (judge, llm routing policy) where the model accepts it:
// the same request must give the same scores. o-series and gpt-5+ reject any other value (400).
export function deterministicSampling(
  model: Pick<ModelConfig, 'id' | 'upstreamModelId'>,
): { temperature?: 0 } {
  return isReasoningModel(model) ? {} : { temperature: 0 };
}

/** Output cap and sampling of a judge call: the verdict itself is short, the budget is all headroom. */
export function judgeSampling(
  model: Pick<ModelConfig, 'id' | 'upstreamModelId'>,
): { max_tokens: number; temperature?: 0 } {
  return { max_tokens: outputBudget(0), ...deterministicSampling(model) };
}
