import { isDecisionModel } from '@routerly/shared';
import type { Model } from '../api';
import type { SelectOption } from '../components/SearchableSelect';

/** What a selector offers: chat models serve requests, decision models answer predefined questions (never chat). */
export type ModelKind = 'chat' | 'decision';

/** The models a selector of the given kind may offer. The one place that tells the two kinds apart on the dashboard. */
export const modelsOfKind = (models: Model[], kind: ModelKind): Model[] =>
  models.filter(m => (kind === 'decision') === isDecisionModel(m));

/** Options for a model selector: id as label, provider as description. Decision features pass kind 'decision'. */
export const modelOptions = (models: Model[], kind: ModelKind): SelectOption[] =>
  modelsOfKind(models, kind).map(m => ({ value: m.id, label: m.id, description: m.provider }));
