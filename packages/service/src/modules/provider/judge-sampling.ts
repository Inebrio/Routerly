import { isReasoningModel as isReasoningModelId, type ModelConfig } from '@routerly/shared';

// o-series and gpt-5+ reject any temperature other than the default (400), so the judge omits it
// for them. Only the judge body is affected: client requests stay untouched (wire transparency).
// They also spend the output budget on hidden reasoning: at 300 tokens gpt-5-nano returns empty
// content (finish_reason length), so reasoning models get a larger budget.
const JUDGE_MAX_TOKENS = 300;
const REASONING_JUDGE_MAX_TOKENS = 2000;
/** Extra output budget a reasoning model spends on hidden reasoning before the visible text. */
export const REASONING_HEADROOM_TOKENS = 2000;

/** The model name the provider sees: the upstream id, else the id without the provider prefix. */
export function upstreamName(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): string {
  return model.upstreamModelId || model.id.split('/').slice(1).join('/') || model.id;
}

/** o-series and gpt-5 and later (except *-chat): the shared OpenAI model rules. */
export function isReasoningModel(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): boolean {
  return isReasoningModelId(upstreamName(model));
}

// Temperature 0 for internal scoring calls (judge, llm routing policy) where the model accepts it:
// the same request must give the same scores. Reasoning models get no temperature (400 otherwise).
export function deterministicSampling(
  model: Pick<ModelConfig, 'id' | 'upstreamModelId'>,
): { temperature?: 0 } {
  return isReasoningModel(model) ? {} : { temperature: 0 };
}

export function judgeSampling(
  model: Pick<ModelConfig, 'id' | 'upstreamModelId'>,
): { max_tokens: number; temperature?: 0 } {
  return isReasoningModel(model)
    ? { max_tokens: REASONING_JUDGE_MAX_TOKENS }
    : { max_tokens: JUDGE_MAX_TOKENS, temperature: 0 };
}
