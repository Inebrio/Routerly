/**
 * Single sign-on (ROUT-626): the catalogue of identity-provider types, the stored shape of a sign-in system and
 * the helpers shared by the service, the CLI and the dashboard. Presets are DATA: a new OIDC provider is one entry
 * in `SSO_PROVIDER_TYPES` plus its i18n keys, no migration.
 */
import type { UserConfig } from './config.js';

export type SsoProtocol = 'oidc' | 'oauth2' | 'ldap';
export type SsoTypeId = 'oidc' | 'oauth2' | 'keycloak' | 'okta' | 'google' | 'microsoft' | 'azure-b2c' | 'cognito' | 'github' | 'ldap' | 'active-directory';
export type SsoTypeGroup = 'cloud' | 'enterprise' | 'developer' | 'standard';

export interface SsoGroupMapping { group: string; roleId: string; routerIds: string[] }

export interface SsoFieldSpec {
  key: string;
  kind: 'text' | 'url' | 'guid' | 'slug' | 'domains' | 'ldap-url' | 'filter' | 'select' | 'pem';
  required: boolean;
  default?: string;
  /** Part of the identity at the IdP (issuer, tenant, endpoints): locked while accounts are linked. */
  identity: boolean;
  placeholder?: string;
  /** Values of a `select` field. */
  options?: readonly string[];
  /** Shown under the advanced settings of the form. */
  advanced?: boolean;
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

/** LDAP and Active Directory differ only in the user filter and the stable id attribute. */
const ldapFields = (userFilter: string, idField: string): SsoFieldSpec[] => [
  f('serverUrl', 'ldap-url', { placeholder: 'ldaps://ldap.example.com' }),
  f('baseDn', 'text', { placeholder: 'dc=example,dc=com' }),
  f('userFilter', 'filter', { default: userFilter, identity: false, advanced: true }),
  f('idField', 'text', { default: idField, advanced: true }),
  f('emailField', 'text', { default: 'mail', identity: false, advanced: true }),
  f('groupBaseDn', 'text', { identity: false, required: false, advanced: true, placeholder: 'ou=groups,dc=example,dc=com' }),
  f('groupFilter', 'filter', { default: '(|(member={dn})(uniqueMember={dn}))', identity: false, advanced: true }),
  f('security', 'select', { default: 'starttls', options: ['starttls', 'none'], identity: false, advanced: true }),
  f('caCertificate', 'pem', { identity: false, required: false, advanced: true }),
];

export const SSO_PROVIDER_TYPES: readonly SsoTypeDescriptor[] = [
  { type: 'microsoft', protocol: 'oidc', group: 'cloud', name: 'Microsoft Entra ID', fields: [f('tenantId', 'guid', { placeholder: '00000000-0000-0000-0000-000000000000' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://entra.microsoft.com' },
  { type: 'azure-b2c', protocol: 'oidc', group: 'cloud', name: 'Azure AD B2C', fields: [f('tenant', 'slug', { placeholder: 'contoso' }), f('policy', 'text', { placeholder: 'B2C_1_signupsignin' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://portal.azure.com' },
  { type: 'cognito', protocol: 'oidc', group: 'cloud', name: 'AWS Cognito', fields: [f('region', 'slug', { placeholder: 'eu-west-1' }), f('userPoolId', 'text', { placeholder: 'eu-west-1_AbCdEf123' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'cognito:groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://console.aws.amazon.com/cognito' },
  { type: 'google', protocol: 'oidc', group: 'cloud', name: 'Google Workspace', fields: [f('allowedDomains', 'domains', { identity: false, placeholder: 'example.com, example.org' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'hd', ruleKind: 'domain', secretRequired: true, consoleUrl: 'https://console.cloud.google.com/apis/credentials' },
  { type: 'keycloak', protocol: 'oidc', group: 'enterprise', name: 'Keycloak', fields: [f('serverUrl', 'url', { placeholder: 'https://sso.example.com' }), f('realm', 'text', { placeholder: 'master' })], defaultScopes: 'openid email profile', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false },
  { type: 'okta', protocol: 'oidc', group: 'enterprise', name: 'Okta', fields: [f('domain', 'text', { placeholder: 'example.okta.com' }), f('authServer', 'slug', { default: 'default' })], defaultScopes: 'openid email profile groups', defaultGroupsClaim: 'groups', ruleKind: 'group', secretRequired: false, consoleUrl: 'https://developer.okta.com' },
  { type: 'ldap', protocol: 'ldap', group: 'enterprise', name: 'LDAP', fields: ldapFields('(uid={username})', 'entryUUID'), defaultScopes: '', defaultGroupsClaim: 'memberOf', ruleKind: 'group', secretRequired: true },
  { type: 'active-directory', protocol: 'ldap', group: 'enterprise', name: 'Active Directory', fields: ldapFields('(sAMAccountName={username})', 'objectGUID'), defaultScopes: '', defaultGroupsClaim: 'memberOf', ruleKind: 'group', secretRequired: true },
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
  /** Command line sign-in without a local browser (device flow, ROUT-827). Off unless the administrator turns it on; read through `isDeviceLoginOn`. */
  deviceLogin?: boolean;
  /** Cleared whenever the identity-relevant configuration changes. */
  lastTest?: SsoTestResult;
}

/** What a successful «Test connection» proved: each sentence has a code, so a client says it in its own language. */
export const SSO_TEST_MESSAGES = {
  sso_test_discovery: 'Discovery document read ({{issuer}})',
  sso_test_endpoints: 'The endpoints answer (reachability only: the login itself is not tried)',
  sso_test_directory: 'Connected, bind DN accepted, base DN read (no user login tried)',
  sso_test_directory_groups: 'Connected, bind DN accepted, base DN read, group base DN read (no user login tried)',
} as const;
export type SsoTestReason = keyof typeof SSO_TEST_MESSAGES;

/**
 * Outcome of «Test connection», answered by the API and saved as `lastTest`. `message` is the English sentence.
 * A failure has `error` (and `reason`/`params`, as an error answer); a success `reason` (`SSO_TEST_MESSAGES`) and
 * `params`. Results saved by earlier versions have none of the three.
 */
export interface SsoTestResult {
  ok: boolean;
  at: string;
  message: string;
  error?: string;
  reason?: string;
  params?: Record<string, string | number>;
}

export interface SsoProviderView extends Omit<SsoProvider, 'clientSecret'> {
  clientSecretSet: boolean;
  redirectUri: string;
  publicUrlWarning: boolean;
  linkedAccounts: number;
}

export interface SsoPublicProvider { id: string; label: string; type: SsoTypeId; deviceLogin: boolean }

/** Absent = off. */
export const isDeviceLoginOn = (p: { deviceLogin?: boolean }): boolean => p.deviceLogin === true;

/** A pending command line sign-in as shown to the person who is asked to approve it. */
export interface SsoDeviceRequest {
  providerId: string;
  providerLabel: string;
  requestedAt: string;
  /** Seen by the server. */
  requestIp: string;
  /** Declared by the client: not verified. */
  client: { version: string; host: string };
}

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

const ldapUrl = (v: string) => { try { const u = new URL(v); return /^ldaps?:$/.test(u.protocol) && !!u.hostname && !u.username && !u.password && !u.search && !u.hash && (u.pathname === '' || u.pathname === '/'); } catch { return false; } };

/** One parenthesised LDAP filter: parentheses balanced and closed only at the end (escaped ones are `\28`/`\29`). */
const oneFilter = (v: string): boolean => {
  let depth = 0;
  for (let i = 0; i < v.length; i++) {
    if (v[i] === '(') depth++;
    else if (v[i] === ')' && --depth === 0 && i !== v.length - 1) return false;
    if (depth < 0) return false;
  }
  return depth === 0 && v.startsWith('(');
};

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
    if (raw.length > (fs.kind === 'pem' ? 10_000 : 500)) { bad('too long'); continue; }
    if (fs.kind === 'ldap-url' && !ldapUrl(raw)) { bad('must be an ldap:// or ldaps:// URL'); continue; }
    const placeholder = fs.key === 'groupFilter' ? '{dn}' : '{username}';
    if (fs.kind === 'filter' && !(oneFilter(raw) && raw.includes(placeholder))) { bad(`must be one LDAP filter with balanced parentheses, containing ${placeholder}`); continue; }
    if (fs.kind === 'select' && !fs.options?.includes(raw)) { bad(`must be one of: ${fs.options?.join(', ')}`); continue; }
    if (fs.kind === 'pem' && !/^-----BEGIN CERTIFICATE-----[\s\S]+-----END CERTIFICATE-----$/.test(raw)) { bad('must be a PEM certificate'); continue; }
    if (fs.kind === 'text' && raw.length > 200 && !/Dn$/.test(fs.key)) { bad('too long'); continue; }
    if (fs.kind === 'domains') {
      const ds = parseDomains(raw);
      if (!ds.length || ds.some((x) => !DOMAIN.test(x))) { bad('must be a comma-separated list of domains'); continue; }
      params[fs.key] = ds.join(', ');
      continue;
    }
    params[fs.key] = fs.kind === 'url' || fs.kind === 'ldap-url' ? raw.replace(/\/+$/, '') : raw;
  }
  if (type === 'okta' && params['domain'] && !HOST.test(params['domain'])) issues.push({ path: 'params.domain', message: 'must be a host name, for example example.okta.com' });
  if (type === 'cognito' && params['userPoolId'] && !/^[\w-]+_[A-Za-z0-9]+$/.test(params['userPoolId'])) issues.push({ path: 'params.userPoolId', message: 'must look like eu-west-1_AbCdEf123' });
  return { params, issues };
}

/** Fields whose change is refused while accounts are linked. */
export const ssoIdentityKeys = (type: SsoTypeId): string[] => ssoTypeOf(type)?.fields.filter((x) => x.identity).map((x) => x.key) ?? [];

/** Service address of an account that has no real email: unique per identity, reserved non-routable domain. */
export const ssoPlaceholderEmail = (providerId: string, externalId: string): string => `${externalId.toLowerCase().replace(/[^a-z0-9._-]/g, '_')}@${providerId}.sso.invalid`;
export const isSsoPlaceholderEmail = (email: string): boolean => email.endsWith('.sso.invalid');

export const SSO_EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
