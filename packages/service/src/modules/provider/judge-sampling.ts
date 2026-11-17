import type { ModelConfig } from '@routerly/shared';

// o-series and gpt-5 reject any temperature other than the default (400), so the judge omits it
// for them. Only the judge body is affected: client requests stay untouched (wire transparency).
const FIXED_TEMPERATURE = /^(o\d|gpt-5)/;

export function judgeSampling(model: Pick<ModelConfig, 'id' | 'upstreamModelId'>): { temperature?: 0 } {
  const upstream = model.upstreamModelId || model.id.split('/').slice(1).join('/') || model.id;
  return FIXED_TEMPERATURE.test(upstream) ? {} : { temperature: 0 };
}
