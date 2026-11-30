import { Building2, Cloud, FolderTree, Fingerprint, Globe, KeyRound, Plug, ShieldCheck, GitBranch } from 'lucide-react';
import type { SsoTypeId } from '@routerly/shared';

const ICONS: Record<SsoTypeId, typeof Cloud> = {
  microsoft: Cloud, 'azure-b2c': Cloud, cognito: Cloud, google: Globe, keycloak: KeyRound, okta: ShieldCheck, github: GitBranch, oidc: Fingerprint, oauth2: Plug, ldap: FolderTree, 'active-directory': Building2,
};

/** One icon per sign-in provider type: login buttons, the systems list and the type picker. */
export function SsoTypeIcon({ type, size = 15 }: { type: string; size?: number }) {
  const Icon = ICONS[type as SsoTypeId] ?? Fingerprint;
  return <Icon size={size} aria-hidden="true" />;
}
