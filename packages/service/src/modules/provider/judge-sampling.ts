import type { ModelConfig } from '@routerly/shared';

// o-series and gpt-5 reject any temperature other than the default (400), so the judge omits it
// for them. Only the judge body is affected: client requests stay untouched (wire transparency).
// They also spend the output budget on hidden reasoning: at 300 tokens gpt-5-nano returns empty
// content (finish_reason length), so reasoning models get a larger budget.
const REASONING_MODEL = /^(o\d|gpt-5)/;
const JUDGE_MAX_TOKENS = 300;
const REASONING_JUDGE_MAX_TOKENS = 2000;

function isReasoningModel(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): boolean {
  const upstream = model.upstreamModelId || model.id.split('/').slice(1).join('/') || model.id;
  return REASONING_MODEL.test(upstream);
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
