import type { TFunction } from 'i18next';
import type { Profile, ProfileKind } from '../api';

export const PROFILE_KINDS: ProfileKind[] = ['routing', 'optimizer', 'security'];

/** Name of a profile kind: same words as the router tabs (one source, one name per concept). */
export function kindLabel(t: TFunction, kind: ProfileKind): string {
  return t(`routers.layout.tabs.${kind}`);
}

/**
 * Display name of a profile. Built-in presets are translated by id (the service stores
 * the English name); user profiles are user data and stay as typed. The synthetic
 * `custom` profile (a router with its own configuration) reads "Custom" in the UI language.
 */
export function profileLabel(t: TFunction, p: Pick<Profile, 'id' | 'label' | 'builtin'>): string {
  if (p.builtin) return t(`profiles.builtinLabels.${p.id}`, { defaultValue: p.label });
  if (p.id === 'custom') return t('profiles.list.custom');
  return p.label;
}
