import { Fragment, useEffect, useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate, useParams } from 'react-router-dom';
import { ArrowLeft, Plus, Trash2, Zap } from 'lucide-react';
import { SSO_PROVIDER_TYPES, SSO_TYPE_GROUPS, ssoTypeOf, type SsoGroupMapping, type SsoFieldSpec, type SsoProviderView, type SsoTypeId } from '@routerly/shared';
import { getSsoProvider, createSsoProvider, updateSsoProvider, testSsoProvider, testSsoDraft, getSsoRedirectUri, getRoles, getRouters, type SsoProviderBody, type SsoTestResult } from '../api';
import { useAuth } from '../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../hooks/useUnsavedChanges';
import { Toggle } from '../components/Toggle';
import { SearchableSelect } from '../components/SearchableSelect';
import { MultiSelect } from '../components/MultiSelect';
import { SortableList } from '../components/SortableList';
import { CopyBlock } from '../components/CopyBlock';
import { AdvancedSettings } from '../components/AdvancedSettings';
import { SsoTypeIcon } from '../components/SsoTypeIcon';
import { testOutcomeText } from '../utils/apiErrorText';

interface Row extends SsoGroupMapping { key: number }
interface Draft {
  id: string; label: string; type: SsoTypeId | ''; enabled: boolean; params: Record<string, string>;
  clientId: string; clientSecret: string; clearSecret: boolean; mappings: Row[]; defaultRoleId: string;
  groupsClaim: string; scopes: string; sessionMaxHours: string; deviceLogin: boolean;
}

const SLUG = /^[a-z0-9-]{1,40}$/;
const LIST = '/dashboard/settings/access';

function toDraft(p?: SsoProviderView): Draft {
  return {
    id: p?.id ?? '', label: p?.label ?? '', type: p?.type ?? '', enabled: p?.enabled ?? false, params: { ...(p?.params ?? {}) },
    clientId: p?.clientId ?? '', clientSecret: '', clearSecret: false,
    mappings: (p?.mappings ?? []).map((m, i) => ({ ...m, key: i + 1 })), defaultRoleId: p?.defaultRoleId ?? '',
    groupsClaim: p?.groupsClaim ?? '', scopes: p?.scopes ?? '', sessionMaxHours: p?.sessionMaxHours ? String(p.sessionMaxHours) : '', deviceLogin: p?.deviceLogin === true,
  };
}

/** Dedicated page: create (`/settings/access/new`) or edit (`/settings/access/:id`). Twins: ConnectionFormPage (type grid) and McpServerFormPage (page, read-only mode, unsaved changes). */
export function AccessFormPage() {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const { id } = useParams<{ id?: string }>();
  const { can } = useAuth();
  const creating = !id;
  const ro = !can('settings:write');
  const [current, setCurrent] = useState<SsoProviderView | null>(null);
  const [draft, setDraft] = useState<Draft>(() => toDraft());
  const [redirect, setRedirect] = useState<{ redirectUri: string; publicUrlWarning: boolean } | null>(null);
  const [loading, setLoading] = useState(!creating);
  const [loadError, setLoadError] = useState('');
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<SsoTestResult | null>(null);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [roles, setRoles] = useState<Array<{ value: string; label: string }>>([]);
  const [routers, setRouters] = useState<Array<{ value: string; label: string }>>([]);
  const [nextKey, setNextKey] = useState(1000);
  const { isBlocked, proceed, reset } = useUnsavedChanges(dirty);

  useEffect(() => {
    getSsoRedirectUri().then(setRedirect).catch(() => { /* the address block stays hidden */ });
    getRoles().then(r => setRoles(r.map(x => ({ value: x.id, label: x.name })))).catch(() => { /* the selects stay empty */ });
    getRouters().then(r => setRouters(r.map(x => ({ value: x.id, label: x.name })))).catch(() => { /* same */ });
  }, []);
  useEffect(() => {
    if (creating) return;
    setLoading(true);
    getSsoProvider(id)
      .then(p => { setCurrent(p); setDraft(toDraft(p)); setDirty(false); setLoadError(''); })
      .catch(e => setLoadError(e instanceof Error ? e.message : t('access.errors.loadFailed')))
      .finally(() => setLoading(false));
  }, [id]);

  const desc = draft.type ? ssoTypeOf(draft.type) : undefined;
  const patch = (p: Partial<Draft>) => { setDraft(d => ({ ...d, ...p })); setDirty(true); setTestResult(null); };
  const setParam = (k: string, v: string) => patch({ params: { ...draft.params, [k]: v } });
  const idInvalid = creating && draft.id !== '' && !SLUG.test(draft.id);
  const locked = (identity: boolean) => !creating && identity && (current?.linkedAccounts ?? 0) > 0;
  const goBack = () => navigate(LIST);
  const leaveSaved = (to: string) => { flushSync(() => setDirty(false)); navigate(to); };
  const err = (path: string) => fieldErrors[path] && <div className="form-error" role="alert">{fieldErrors[path]}</div>;
  const typeName = (type: string) => t(`access.type.${type}.name`, { defaultValue: ssoTypeOf(type)?.name ?? type });

  function pickType(type: SsoTypeId) {
    const d = ssoTypeOf(type)!;
    const params = Object.fromEntries(d.fields.filter(f => f.default).map(f => [f.key, f.default!]));
    setDraft(cur => ({ ...cur, type, params, label: cur.label && cur.label !== typeName(cur.type || '') ? cur.label : typeName(type), id: cur.id || type }));
    setDirty(true); setTestResult(null); setFieldErrors({});
  }

  // LDAP: client id and secret are the bind DN and bind password; no redirect, no scopes.
  const ldap = desc?.protocol === 'ldap';

  async function test() {
    if (!draft.type) return;
    setTesting(true); setTestResult(null); setError('');
    try { setTestResult(creating || dirty ? await testSsoDraft(draft.type, draft.params, ...(ldap ? [{ clientId: draft.clientId.trim(), clientSecret: draft.clientSecret }] : [])) : await testSsoProvider(id!)); }
    catch (e) { setTestResult({ ok: false, message: e instanceof Error ? e.message : t('access.errors.testFailed'), at: new Date().toISOString() }); }
    finally { setTesting(false); }
  }

  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!draft.type) { setError(t('access.form.pickTypeFirst')); return; }
    setSaving(true); setError(''); setFieldErrors({});
    const hours = draft.sessionMaxHours.trim() === '' ? null : Number(draft.sessionMaxHours);
    const body: SsoProviderBody = {
      label: draft.label.trim(), enabled: draft.enabled, params: draft.params, clientId: draft.clientId.trim(),
      mappings: draft.mappings.map(({ key: _k, ...m }) => ({ ...m, group: m.group.trim() })),
      defaultRoleId: draft.defaultRoleId || null, groupsClaim: draft.groupsClaim.trim() || null, scopes: ldap ? null : draft.scopes.trim() || null, sessionMaxHours: hours, ...(ldap ? {} : { deviceLogin: draft.deviceLogin }),
      ...(draft.clearSecret ? { clientSecret: '' } : draft.clientSecret ? { clientSecret: draft.clientSecret } : {}),
    };
    try {
      if (creating) await createSsoProvider({ ...body, id: draft.id, type: draft.type });
      else await updateSsoProvider(id, body);
      leaveSaved(LIST);
    } catch (e) {
      const fields = (e as { fields?: Array<{ path: string; message: string }> }).fields;
      if (fields?.length) setFieldErrors(Object.fromEntries(fields.map(f => [f.path, f.message])));
      setError(e instanceof Error ? e.message : t('access.errors.saveFailed'));
      setSaving(false);
    }
  }

  const back = (
    <button type="button" className="btn-icon" style={{ marginBottom: 12, display: 'inline-flex', alignItems: 'center', gap: 6, padding: 4, width: 'fit-content' }} onClick={goBack}>
      <ArrowLeft size={16} /><span style={{ fontSize: '0.8rem', fontWeight: 500 }}>{t('access.form.back')}</span>
    </button>
  );

  if (loading) return <div className="loading-center"><div className="spinner" /></div>;
  if (loadError) return <>{back}<div className="form-error" role="alert">{loadError}</div></>;

  const uri = current?.redirectUri ?? redirect?.redirectUri;
  const warn = current?.publicUrlWarning ?? redirect?.publicUrlWarning;
  const ruleKind = desc?.ruleKind ?? 'group';
  const advancedFields = desc?.fields.filter(f => f.advanced) ?? [];
  const advancedNeedsAttention = !!(draft.groupsClaim || draft.scopes || draft.sessionMaxHours || fieldErrors['groupsClaim'] || fieldErrors['scopes'] || fieldErrors['sessionMaxHours']
    || advancedFields.some(f => fieldErrors[`params.${f.key}`] || (draft.params[f.key] ?? '') !== (f.default ?? '')));
  /** LDAP tests an unsaved form only with the password typed: a stored one is never sent to a changed server. */
  const testNeedsPassword = ldap && (creating || dirty) && !draft.clientSecret;
  const secretRequired = !!desc?.secretRequired;
  const fieldHelp = (k: string) => {
    const key = `access.fieldHint.${ldap ? 'ldap_' : ''}${k}`;
    return i18n.exists(key) ? t(key) : '';
  };

  const paramField = (f: SsoFieldSpec) => {
    // ldaps:// is TLS from the start: the choice does not apply.
    if (f.key === 'security' && /^\s*ldaps:/i.test(draft.params['serverUrl'] ?? '')) return null;
    const inputId = `acc-f-${f.key}`;
    const value = draft.params[f.key] ?? '';
    const disabled = ro || locked(f.identity);
    const required = f.required && !f.default;
    const label = `${t(`access.field.${f.key}`)}${required ? ' *' : ''}`;
    return (
      <div className="form-group" key={f.key}>
        {f.kind === 'select' ? <span className="form-label">{label}</span> : <label className="form-label" htmlFor={inputId}>{label}</label>}
        {f.kind === 'select' ? (
          <div className="segmented" role="group" aria-label={label}>
            {f.options!.map(o => (
              <button key={o} type="button" className={`segmented-item${(value || f.default) === o ? ' is-active' : ''}`} aria-pressed={(value || f.default) === o} disabled={disabled} onClick={() => setParam(f.key, o)}>
                {o === 'none' ? t('access.form.securityNone') : 'STARTTLS'}
              </button>
            ))}
          </div>
        ) : f.kind === 'pem' ? (
          <textarea id={inputId} className="form-input mono" dir="ltr" rows={5} value={value} disabled={disabled} placeholder="-----BEGIN CERTIFICATE-----" onChange={e => setParam(f.key, e.target.value)} />
        ) : (
          <input id={inputId} className="form-input" value={value} required={required} disabled={disabled} placeholder={f.default ?? f.placeholder} onChange={e => setParam(f.key, e.target.value)} />
        )}
        {f.key === 'security' && value === 'none' && <div className="notice-warning" role="alert" style={{ marginTop: 8 }}>{t('access.form.plaintextWarning')}</div>}
        {locked(f.identity) && <p className="form-hint">{t('access.form.lockedHint')}</p>}
        {fieldHelp(f.key) && <p className="form-hint">{fieldHelp(f.key)}</p>}
        {err(`params.${f.key}`)}
      </div>
    );
  };

  const claimField = desc && (
    <div className="form-group">
        <label className="form-label" htmlFor="acc-claim">{t(ldap ? 'access.form.groupsAttribute' : 'access.form.groupsClaim')}</label>
        <input id="acc-claim" className="form-input" value={draft.groupsClaim} disabled={ro} placeholder={desc.defaultGroupsClaim} onChange={e => patch({ groupsClaim: e.target.value })} />
        <p className="form-hint">{t(ldap ? 'access.form.groupsAttributeHint' : 'access.form.groupsClaimHint')}</p>
        {err('groupsClaim')}
      </div>
  );

  return (
    <>
      <div style={{ marginBottom: 24 }}>
        {back}
        <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--text-primary)', margin: 0 }}>
          {creating ? t('access.form.titleNew') : t('access.form.titleEdit', { name: current?.label ?? id })}
        </h1>
      </div>
      <form onSubmit={save} autoComplete="off" style={{ maxWidth: 760 }}>
        {ro && <div className="notice-info" style={{ marginBottom: 12 }}>{t('access.readOnly')}</div>}

        {creating && (
          <div className="form-group">
            <span className="form-label">{t('access.form.pickType')}</span>
            {SSO_TYPE_GROUPS.map(group => {
              const inGroup = SSO_PROVIDER_TYPES.filter(x => x.group === group);
              const groupLabel = t(`access.group.${group}`);
              return (
                <div key={group} className="provider-group">
                  <div className="provider-group-title">{groupLabel}</div>
                  <div className="provider-grid" role="group" aria-label={groupLabel}>
                    {inGroup.map(x => (
                      <button key={x.type} type="button" className="provider-tile" aria-pressed={x.type === draft.type} onClick={() => pickType(x.type)}>
                        <SsoTypeIcon type={x.type} /> {typeName(x.type)}
                      </button>
                    ))}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {desc && (
          <>
            {!creating && <p className="form-hint" style={{ marginBottom: 12, display: 'flex', alignItems: 'center', gap: 6 }}><SsoTypeIcon type={desc.type} /> {typeName(desc.type)}</p>}
            <p className="form-hint" style={{ marginBottom: 12 }}>{t(`access.type.${desc.type}.description`)}</p>

            <div className="form-group">
              <label className="form-label" htmlFor="acc-label">{t('access.form.label')}</label>
              <input id="acc-label" className="form-input" value={draft.label} required disabled={ro} onChange={e => patch({ label: e.target.value })} />
              <p className="form-hint">{t('access.form.labelHint')}</p>
              {err('label')}
            </div>
            {creating && (
              <div className="form-group">
                <label className="form-label" htmlFor="acc-id">{t('access.form.id')}</label>
                <input id="acc-id" className="form-input" value={draft.id} required pattern="[a-z0-9\-]{1,40}" onChange={e => patch({ id: e.target.value })} />
                <p className="form-hint" style={{ color: idInvalid ? 'var(--danger)' : 'var(--text-muted)' }}>{t('access.form.idHint')}</p>
                {err('id')}
              </div>
            )}

            {desc.fields.filter(f => !f.advanced).map(paramField)}

            <div className="form-row">
              <div className="form-group">
                <label className="form-label" htmlFor="acc-client-id">{t(ldap ? 'access.form.bindDn' : 'access.form.clientId')}</label>
                <input id="acc-client-id" className="form-input" value={draft.clientId} required disabled={ro} onChange={e => patch({ clientId: e.target.value })} />
                {err('clientId')}
              </div>
              <div className="form-group">
                <label className="form-label" htmlFor="acc-secret">{t(ldap ? 'access.form.bindPassword' : 'access.form.clientSecret')}{secretRequired ? ' *' : ''}</label>
                <input id="acc-secret" type="password" className="form-input" autoComplete="new-password" value={draft.clientSecret} disabled={ro || draft.clearSecret} required={secretRequired && !current?.clientSecretSet}
                  placeholder={current?.clientSecretSet ? t('access.form.secretKept') : secretRequired ? '' : t('access.form.secretNone')} onChange={e => patch({ clientSecret: e.target.value })} />
                {current?.clientSecretSet && !ro && !secretRequired && (
                  <label className="form-hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <input type="checkbox" checked={draft.clearSecret} onChange={e => patch({ clearSecret: e.target.checked })} /> {t('access.form.removeSecret')}
                  </label>
                )}
                {err('clientSecret')}
              </div>
            </div>

            {!ldap && <div className="form-group">
              <label className="form-label">{t('access.form.redirectUri')}</label>
              {uri && <CopyBlock text={uri} />}
              <p className="form-hint">{t(`access.type.${desc.type}.register`)}</p>
              {warn && <div className="notice-warning" role="alert">{t('access.form.publicUrlWarning')}</div>}
            </div>}

            <div className="form-group">
              <Toggle checked={draft.enabled} onChange={v => patch({ enabled: v })} disabled={ro} label={t('access.form.enabled')} hint={t('access.form.enabledHint')} />
              {err('enabled')}
            </div>

            {/* A directory system signs in with a typed password: it never needs a browser, so no device login. */}
            {!ldap && <div className="form-group">
              <Toggle checked={draft.deviceLogin} onChange={v => patch({ deviceLogin: v })} disabled={ro} label={t('access.form.deviceLogin')} hint={t('access.form.deviceLoginHint')} />
              {err('deviceLogin')}
            </div>}

            <div className="form-group">
              <button type="button" className="btn btn-secondary" disabled={testing || ro || testNeedsPassword} onClick={() => void test()}><Zap size={15} /> {testing ? t('access.form.testing') : t('access.form.test')}</button>
              {testResult && <div className={testResult.ok ? 'notice-info' : 'form-error'} role="status" style={{ marginTop: 8 }}>{testResult.ok ? t('access.form.testOk') : t('access.form.testFailed')}: {testOutcomeText(testResult)}</div>}
              <p className="form-hint">{t(testNeedsPassword ? 'access.form.testNeedsPassword' : ({ oidc: 'access.form.testHintOidc', oauth2: 'access.form.testHintOauth', ldap: 'access.form.testHintLdap' } as const)[desc.protocol])}</p>
            </div>

            <h4 style={{ margin: '20px 0 4px' }}>{t('access.form.mappings')}</h4>
            <p className="form-hint">{t(`access.form.mappingsHint.${ruleKind}`)}</p>
            {draft.mappings.length === 0 ? (
              <div className="empty-state" style={{ padding: 16 }}><p>{t('access.form.noMappings')}</p></div>
            ) : (
              <SortableList
                items={draft.mappings} getKey={r => String(r.key)} onChange={mappings => patch({ mappings })} disabled={ro} ariaLabel={t('access.form.mappings')}
                renderItem={(r, i) => (
                  <div className="sso-rule">
                    <div>
                      <input className="form-input" aria-label={t(`access.ruleKind.${ruleKind}`)} placeholder={t(`access.ruleKind.${ruleKind}`)} value={r.group} disabled={ro}
                        onChange={e => patch({ mappings: draft.mappings.map(x => (x.key === r.key ? { ...x, group: e.target.value } : x)) })} />
                      {err(`mappings.${i}.group`)}
                    </div>
                    <div>
                      <SearchableSelect options={roles} value={r.roleId} disabled={ro} ariaLabel={t('access.form.role')} placeholder={t('access.form.role')}
                        onChange={v => patch({ mappings: draft.mappings.map(x => (x.key === r.key ? { ...x, roleId: v } : x)) })} />
                      {err(`mappings.${i}.roleId`)}
                    </div>
                    <div>
                      <MultiSelect options={routers} value={r.routerIds} disabled={ro} placeholder={t('access.form.allRouters')}
                        onChange={v => patch({ mappings: draft.mappings.map(x => (x.key === r.key ? { ...x, routerIds: v } : x)) })} />
                      {Object.entries(fieldErrors).filter(([p]) => p.startsWith(`mappings.${i}.routerIds`)).map(([p, m]) => <div key={p} className="form-error" role="alert">{m}</div>)}
                    </div>
                  </div>
                )}
                renderActions={r => !ro && (
                  <button type="button" className="btn btn-icon" aria-label={t('access.form.removeRule', { group: r.group || '…' })} title={t('access.form.removeRule', { group: r.group || '…' })}
                    onClick={() => patch({ mappings: draft.mappings.filter(x => x.key !== r.key) })}><Trash2 size={14} /></button>
                )}
              />
            )}
            {!ro && (
              <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: 8 }}
                onClick={() => { patch({ mappings: [...draft.mappings, { key: nextKey, group: '', roleId: '', routerIds: [] }] }); setNextKey(nextKey + 1); }}>
                <Plus size={14} /> {t('access.form.addRule')}
              </button>
            )}

            <div className="form-group" style={{ marginTop: 20 }}>
              <label className="form-label">{t('access.form.defaultRole')}</label>
              <SearchableSelect options={roles} value={draft.defaultRoleId} clearable disabled={ro} ariaLabel={t('access.form.defaultRole')} placeholder={t('access.form.defaultRoleNone')} onChange={v => patch({ defaultRoleId: v })} />
              {err('defaultRoleId')}
              <p className="form-hint">{t('access.form.defaultRoleHint')}</p>
            </div>

            <AdvancedSettings forceOpen={advancedNeedsAttention} testId="access-advanced">
              {/* LDAP: the groups attribute sits with the other group settings. */}
              {advancedFields.map(x => (x.key === 'groupBaseDn' ? <Fragment key={x.key}>{claimField}{paramField(x)}</Fragment> : paramField(x)))}
              {!ldap && claimField}
              {!ldap && <div className="form-group">
                <label className="form-label" htmlFor="acc-scopes">{t('access.form.scopes')}</label>
                <input id="acc-scopes" className="form-input" value={draft.scopes} disabled={ro} placeholder={desc.defaultScopes} onChange={e => patch({ scopes: e.target.value })} />
                <p className="form-hint">{t('access.form.scopesHint')}</p>
                {err('scopes')}
              </div>}
              <div className="form-group">
                <label className="form-label" htmlFor="acc-hours">{t('access.form.sessionMaxHours')}</label>
                <input id="acc-hours" type="number" min={1} max={720} step={1} className="form-input" style={{ maxWidth: 160 }} value={draft.sessionMaxHours} disabled={ro} placeholder="12" onChange={e => patch({ sessionMaxHours: e.target.value })} />
                <p className="form-hint">{t('access.form.sessionMaxHoursHint')}</p>
                {err('sessionMaxHours')}
              </div>
            </AdvancedSettings>
          </>
        )}

        {error && <div className="form-error" role="alert" style={{ margin: '12px 0' }}>{error}</div>}
        <div style={{ display: 'flex', gap: 12, marginTop: 8, paddingTop: 16, borderTop: '1px solid var(--border)' }}>
          <button type="button" className="btn btn-secondary" onClick={goBack} disabled={saving}>{ro ? t('access.close') : t('common.cancel')}</button>
          {!ro && <button type="submit" className="btn btn-primary" disabled={saving || idInvalid || !draft.type}>{saving ? t('access.saving') : t('access.save')}</button>}
        </div>
      </form>
      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
