/**
 * Single sign-on (ROUT-626): the catalogue of identity-provider types, the stored shape of a sign-in system and
 * the helpers shared by the service, the CLI and the dashboard. Presets are DATA: a new OIDC provider is one entry
 * in `SSO_PROVIDER_TYPES` plus its i18n keys, no migration.
 */
import type { UserConfig } from './config.js';

export type SsoProtocol = 'oidc' | 'oauth2';
export type SsoTypeId = 'oidc' | 'oauth2' | 'keycloak' | 'okta' | 'google' | 'microsoft' | 'azure-b2c' | 'cognito' | 'github';
export type SsoTypeGroup = 'cloud' | 'enterprise' | 'developer' | 'standard';

export interface SsoGroupMapping { group: string; roleId: string; routerIds: string[] }

export interface SsoFieldSpec {
  key: string;
  kind: 'text' | 'url' | 'guid' | 'slug' | 'domains';
  required: boolean;
  default?: string;
  /** Part of the identity at the IdP (issuer, tenant, endpoints): locked while accounts are linked. */
  identity: boolean;
  placeholder?: string;
}

export interface SsoTypeDescriptor {
  type: SsoTypeId;
  protocol: SsoProtocol;
  group: SsoTypeGroup;
  /** English name (CLI); the dashboard translates `access.type.<type>.name`. */
  name: string;
  fields: SsoFieldSpec[];
  defaultScopes: string;
  /** Claim (OIDC) or userinfo field (OAuth 2.0) that lists the groups. */
  defaultGroupsClaim: string;
  /** What a mapping rule matches: a group, a domain, an organisation or team. */
  ruleKind: 'group' | 'domain' | 'org';
  /** The IdP only works with a client secret (no public PKCE client). */
  secretRequired: boolean;
  consoleUrl?: string;
}

const f = (key: string, kind: SsoFieldSpec['kind'], opts: Partial<SsoFieldSpec> = {}): SsoFieldSpec => ({ key, kind, required: true, identity: true, ...opts });

export const SSO_PROVIDER_TYPES: readonly SsoTypeDescriptor[] = [
  { type: 'microsoft', protocol: 'oidc', group: 'cloud', name: 'Microsoft Entra ID', fields: [f('tenantId', 'guid', { placeholder: '00000000-0000-0000-0000-000000000000' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://entra.microsoft.com' },
  { type: 'azure-b2c', protocol: 'oidc', group: 'cloud', name: 'Azure AD B2C', fields: [f('tenant', 'slug', { placeholder: 'contoso' }), f('policy', 'text', { placeholder: 'B2C_1_signupsignin' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://portal.azure.com' },
  { type: 'cognito', protocol: 'oidc', group: 'cloud', name: 'AWS Cognito', fields: [f('region', 'slug', { placeholder: 'eu-west-1' }), f('userPoolId', 'text', { placeholder: 'eu-west-1_AbCdEf123' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'cognito:groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://console.aws.amazon.com/cognito' },
  { type: 'google', protocol: 'oidc', group: 'cloud', name: 'Google Workspace', fields: [f('allowedDomains', 'domains', { identity: false, placeholder: 'example.com, example.org' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'hd', ruleKind: 'domain', secretRequired: true, consoleUrl: 'https://console.cloud.google.com/apis/credentials' },
  { type: 'keycloak', protocol: 'oidc', group: 'enterprise', name: 'Keycloak', fields: [f('serverUrl', 'url', { placeholder: 'https://sso.example.com' }), f('realm', 'text', { placeholder: 'master' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false },
  { type: 'okta', protocol: 'oidc', group: 'enterprise', name: 'Okta', fields: [f('domain', 'text', { placeholder: 'example.okta.com' }), f('authServer', 'slug', { default: 'default' })], defaultScopes: 'openid email profile groups', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://developer.okta.com' },
  { type: 'github', protocol: 'oauth2', group: 'developer', name: 'GitHub', fields: [], defaultScopes: 'read:user user:email read:org', defaultGroupsClaim: 'groups', ruleKind: 'org', secretRequired: true, consoleUrl: 'https://github.com/settings/developers' },
  { type: 'oidc', protocol: 'oidc', group: 'standard', name: 'OpenID Connect', fields: [f('issuer', 'url', { placeholder: 'https://idp.example.com' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false },
  { type: 'oauth2', protocol: 'oauth2', group: 'standard', name: 'OAuth 2.0', fields: [
    f('authorizationUrl', 'url'), f('tokenUrl', 'url'), f('userinfoUrl', 'url'),
    f('idField', 'text', { default: 'sub' }), f('emailField', 'text', { default: 'email', identity: false }), f('nameField', 'text', { default: 'name', identity: false }), f('groupsField', 'text', { default: 'groups', identity: false, required: false }),
  ], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false },
];

export const SSO_TYPE_GROUPS: readonly SsoTypeGroup[] = ['cloud', 'enterprise', 'developer', 'standard'];

export const ssoTypeOf = (type: string): SsoTypeDescriptor | undefined => SSO_PROVIDER_TYPES.find((t) => t.type === type);

/** A sign-in system as stored in `config/sso-providers.json` (0600). */
export interface SsoProvider {
  /** Immutable slug `[a-z0-9-]`. */
  id: string;
  label: string;
  type: SsoTypeId;
  enabled: boolean;
  /** Values of the type's fields (`SsoTypeDescriptor.fields`), as strings. */
  params: Record<string, string>;
  clientId: string;
  /** Encrypted at rest. Never returned by the API (`clientSecretSet`). Absent = public client (PKCE only). */
  clientSecret?: string;
  /** Rules in order: the first matching rule gives the role, matching rules together give the routers. */
  mappings: SsoGroupMapping[];
  /** Role for a user whose groups match no rule. Absent = login refused (`sso_no_group`). */
  defaultRoleId?: string;
  groupsClaim?: string;
  scopes?: string;
  /** Hours an SSO session can be refreshed after the IdP login. Default 12, 1-720. */
  sessionMaxHours?: number;
  /** Cleared whenever the identity-relevant configuration changes. */
  lastTest?: { ok: boolean; at: string; message: string };
}

export interface SsoProviderView extends Omit<SsoProvider, 'clientSecret'> {
  clientSecretSet: boolean;
  redirectUri: string;
  publicUrlWarning: boolean;
  linkedAccounts: number;
}

export interface SsoPublicProvider { id: string; label: string; type: SsoTypeId }

export const SSO_SESSION_MAX_HOURS_DEFAULT = 12;
export const SSO_MAX_HOURS_RANGE = { min: 1, max: 720 } as const;

/** Legacy single OIDC config (`settings.sso`), read only by the migration. */
export interface LegacySsoConfig {
  enabled: boolean;
  issuer: string;
  clientId: string;
  clientSecret?: string;
  groupsClaim?: string;
  mappings: SsoGroupMapping[];
  defaultRoleId?: string;
  sessionMaxHours?: number;
}

type AccountLike = Pick<UserConfig, 'source' | 'ssoProviderId'>;
/** The one place that recognises an SSO account (`oidc` is the pre-migration value). */
export const isSsoAccount = (u: AccountLike): boolean => u.source === 'sso' || u.source === 'oidc';
export const ssoProviderIdOf = (u: AccountLike): string | undefined => u.ssoProviderId ?? (u.source === 'oidc' ? 'oidc' : undefined);

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLUG = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/;
const HOST = /^[a-z0-9]([a-z0-9.-]{0,251}[a-z0-9])?$/i;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

export const parseDomains = (v: string | undefined): string[] => (v ?? '').split(/[\s,;]+/).map((d) => d.trim().toLowerCase()).filter(Boolean);

const httpUrl = (v: string) => { try { const u = new URL(v); return /^https?:$/.test(u.protocol) && !u.username && !u.hash; } catch { return false; } };

export interface SsoParamIssue { path: string; message: string }

/** Validates and normalises the params of a type: defaults filled, unknown keys dropped. */
export function normalizeSsoParams(type: SsoTypeId, input: Record<string, string | undefined>): { params: Record<string, string>; issues: SsoParamIssue[] } {
  const d = ssoTypeOf(type);
  const issues: SsoParamIssue[] = [];
  const params: Record<string, string> = {};
  if (!d) return { params, issues: [{ path: 'type', message: `Unknown type "${type}"` }] };
  for (const fs of d.fields) {
    const raw = (input[fs.key] ?? '').trim() || fs.default || '';
    const bad = (message: string) => issues.push({ path: `params.${fs.key}`, message });
    if (!raw) { if (fs.required) bad('required'); continue; }
    if (fs.kind === 'url' && !httpUrl(raw)) { bad('must be an http(s) URL'); continue; }
    if (fs.kind === 'guid' && !GUID.test(raw)) { bad('must be the tenant GUID (not "common", "organizations", "consumers" or a domain)'); continue; }
    if (fs.kind === 'slug' && !SLUG.test(raw)) { bad('invalid value'); continue; }
    if (fs.kind === 'text' && raw.length > 200) { bad('too long'); continue; }
    if (fs.kind === 'domains') {
      const ds = parseDomains(raw);
      if (!ds.length || ds.some((x) => !DOMAIN.test(x))) { bad('must be a comma-separated list of domains'); continue; }
      params[fs.key] = ds.join(', ');
      continue;
    }
    params[fs.key] = fs.kind === 'url' ? raw.replace(/\/+$/, '') : raw;
  }
  if (type === 'okta' && params['domain'] && !HOST.test(params['domain'])) issues.push({ path: 'params.domain', message: 'must be a host name, for example example.okta.com' });
  if (type === 'cognito' && params['userPoolId'] && !/^[\w-]+_[A-Za-z0-9]+$/.test(params['userPoolId'])) issues.push({ path: 'params.userPoolId', message: 'must look like eu-west-1_AbCdEf123' });
  return { params, issues };
}

/** Issuer of an OIDC type, composed from its params. `undefined` for OAuth 2.0 types. */
export function ssoIssuer(type: SsoTypeId, p: Record<string, string>): string | undefined {
  switch (type) {
    case 'oidc': return p['issuer'];
    case 'keycloak': return `${p['serverUrl']}/realms/${encodeURIComponent(p['realm'] ?? '')}`;
    case 'okta': return `https://${p['domain']}/oauth2/${p['authServer'] ?? 'default'}`;
    case 'google': return 'https://accounts.google.com';
    case 'microsoft': return `https://login.microsoftonline.com/${p['tenantId']}/v2.0`;
    case 'azure-b2c': return `https://${p['tenant']}.b2clogin.com/${p['tenant']}.onmicrosoft.com/${p['policy']}/v2.0`;
    case 'cognito': return `https://cognito-idp.${p['region']}.amazonaws.com/${p['userPoolId']}`;
    default: return undefined;
  }
}

/** Endpoints of an OAuth 2.0 type. */
export function ssoOAuthEndpoints(type: SsoTypeId, p: Record<string, string>): { authorizationUrl: string; tokenUrl: string; userinfoUrl: string } | undefined {
  if (type === 'github') return { authorizationUrl: 'https://github.com/login/oauth/authorize', tokenUrl: 'https://github.com/login/oauth/access_token', userinfoUrl: 'https://api.github.com/user' };
  if (type === 'oauth2') return { authorizationUrl: p['authorizationUrl']!, tokenUrl: p['tokenUrl']!, userinfoUrl: p['userinfoUrl']! };
  return undefined;
}

/** Fields whose change is refused while accounts are linked. */
export const ssoIdentityKeys = (type: SsoTypeId): string[] => ssoTypeOf(type)?.fields.filter((x) => x.identity).map((x) => x.key) ?? [];

/** Service address of an account that has no real email: unique per identity, reserved non-routable domain. */
export const ssoPlaceholderEmail = (providerId: string, externalId: string): string => `${externalId.toLowerCase().replace(/[^a-z0-9._-]/g, '_')}@${providerId}.sso.invalid`;
export const isSsoPlaceholderEmail = (email: string): boolean => email.endsWith('.sso.invalid');

export const SSO_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
