import type { SelectOption } from './SearchableSelect';
import type { Model } from '../api';

/**
 * Options for a model selector: the label is the model's readable name, the id (which
 * carries the connection) is shown separately as the description. Shared so every
 * selector reads the same.
 */
export function modelOptions(models: Pick<Model, 'id' | 'name'>[], ids?: readonly string[]): SelectOption[] {
  const byId = new Map(models.map(m => [m.id, m]));
  return (ids ?? models.map(m => m.id))
    .map(id => ({ value: id, label: byId.get(id)?.name || id, description: id }))
    .sort((a, b) => a.label.localeCompare(b.label));
}
