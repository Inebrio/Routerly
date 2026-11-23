import React, { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { KeyRound, Plus, Save, Trash2, Zap } from 'lucide-react';
import { getRoles, getRouters, getSsoConfig, saveSsoConfig, testSso, type SsoConfigView, type SsoMapping } from '../api';
import { useAuth } from '../AuthContext';
import { Toggle } from './Toggle';
import { SearchableSelect } from './SearchableSelect';
import { MultiSelect } from './MultiSelect';
import { SortableList } from './SortableList';
import { CopyBlock } from './CopyBlock';

interface Row extends SsoMapping { key: number }

/** Settings › Security › Single sign-on (OIDC): provider, redirect URI and the group → role/routers rules. Twin: the Authentication section above it. */
export function SsoSettings() {
  const { t } = useTranslation();
  const { can } = useAuth();
  const canWrite = can('settings:write');
  const [cfg, setCfg] = useState<SsoConfigView | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [secret, setSecret] = useState('');
  const [clearSecret, setClearSecret] = useState(false);
  const [roles, setRoles] = useState<Array<{ value: string; label: string }>>([]);
  const [routers, setRouters] = useState<Array<{ value: string; label: string }>>([]);
  const [error, setError] = useState('');
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  const [nextKey, setNextKey] = useState(1);

  useEffect(() => {
    getSsoConfig()
      .then(c => { setCfg(c); setRows(c.mappings.map((m, i) => ({ ...m, key: i + 1 }))); setNextKey(c.mappings.length + 1); })
      .catch(e => setError(e instanceof Error ? e.message : t('settings.sso.errors.loadFailed')));
    getRoles().then(r => setRoles(r.map(x => ({ value: x.id, label: x.name })))).catch(() => { /* the selects stay empty */ });
    getRouters().then(r => setRouters(r.map(x => ({ value: x.id, label: x.name })))).catch(() => { /* same */ });
  }, []);

  const roleOptions = useMemo(() => roles, [roles]);

  if (!cfg) return error ? <div className="form-error" style={{ maxWidth: 560 }}>{error}</div> : null;

  const patch = (p: Partial<SsoConfigView>) => setCfg({ ...cfg, ...p });
  const setRow = (key: number, p: Partial<SsoMapping>) => setRows(rows.map(r => (r.key === key ? { ...r, ...p } : r)));
  const err = (path: string) => fieldErrors[path] && <div className="form-error" role="alert">{fieldErrors[path]}</div>;

  async function save() {
    setBusy(true); setError(''); setNotice(''); setFieldErrors({});
    try {
      const { clientSecretSet: _s, redirectUri: _r, publicUrlWarning: _w, ...body } = cfg!;
      const saved = await saveSsoConfig({
        ...body,
        mappings: rows.map(({ key: _k, ...m }) => m),
        ...(clearSecret ? { clientSecret: '' } : secret ? { clientSecret: secret } : {}),
      });
      setCfg(saved); setSecret(''); setClearSecret(false); setNotice(t('settings.sso.saved'));
    } catch (e) {
      const fields = (e as { fields?: Array<{ path: string; message: string }> }).fields;
      if (fields?.length) setFieldErrors(Object.fromEntries(fields.map(f => [f.path, f.message])));
      setError(e instanceof Error ? e.message : t('settings.sso.errors.saveFailed'));
    } finally { setBusy(false); }
  }

  async function test() {
    setBusy(true); setError(''); setNotice('');
    try { const r = await testSso(cfg!.issuer); setNotice(t('settings.sso.testOk', { issuer: r.issuer })); }
    catch (e) {
      const detail = e instanceof Error ? e.message : '';
      setError((e as { code?: string }).code === 'sso_unreachable' ? `${t('login.sso.errors.sso_unreachable')} (${detail})` : detail || t('settings.sso.errors.testFailed'));
    }
    finally { setBusy(false); }
  }

  return (
    <section style={{ maxWidth: 760, marginTop: 28 }} aria-labelledby="sso-title">
      <h3 id="sso-title" style={{ fontSize: '0.8rem', textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', marginBottom: 12, display: 'flex', alignItems: 'center', gap: 6 }}>
        <KeyRound size={13} /> {t('settings.sso.title')}
      </h3>
      <p className="form-hint" style={{ marginBottom: 14 }}>{t('settings.sso.intro')}</p>

      <div className="form-group">
        <Toggle checked={cfg.enabled} onChange={v => patch({ enabled: v })} disabled={!canWrite} label={t('settings.sso.enabled')} hint={t('settings.sso.enabledHint')} />
      </div>

      <div className="form-group">
        <label className="form-label" htmlFor="sso-issuer">{t('settings.sso.issuer')}</label>
        <input id="sso-issuer" className="form-input" value={cfg.issuer} disabled={!canWrite} placeholder="https://idp.example.com/realms/corp" onChange={e => patch({ issuer: e.target.value })} />
        {err('issuer')}
      </div>
      <div className="form-row">
        <div className="form-group">
          <label className="form-label" htmlFor="sso-client-id">{t('settings.sso.clientId')}</label>
          <input id="sso-client-id" className="form-input" value={cfg.clientId} disabled={!canWrite} onChange={e => patch({ clientId: e.target.value })} />
          {err('clientId')}
        </div>
        <div className="form-group">
          <label className="form-label" htmlFor="sso-secret">{t('settings.sso.clientSecret')}</label>
          <input id="sso-secret" type="password" className="form-input" autoComplete="new-password" value={secret} disabled={!canWrite || clearSecret}
            placeholder={cfg.clientSecretSet ? t('settings.sso.secretKept') : t('settings.sso.secretNone')} onChange={e => setSecret(e.target.value)} />
          {cfg.clientSecretSet && canWrite && (
            <label className="form-hint" style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
              <input type="checkbox" checked={clearSecret} onChange={e => setClearSecret(e.target.checked)} /> {t('settings.sso.removeSecret')}
            </label>
          )}
        </div>
      </div>
      <div className="form-group">
        <label className="form-label">{t('settings.sso.redirectUri')}</label>
        <CopyBlock text={cfg.redirectUri} />
        <p className="form-hint">{t('settings.sso.redirectUriHint')}</p>
        {cfg.publicUrlWarning && <div className="notice-warning" role="alert">{t('settings.sso.publicUrlWarning')}</div>}
      </div>
      <div className="form-row">
        <div className="form-group">
          <label className="form-label" htmlFor="sso-claim">{t('settings.sso.groupsClaim')}</label>
          <input id="sso-claim" className="form-input" value={cfg.groupsClaim} disabled={!canWrite} onChange={e => patch({ groupsClaim: e.target.value })} />
          <p className="form-hint">{t('settings.sso.groupsClaimHint')}</p>
        </div>
        <div className="form-group">
          <label className="form-label">{t('settings.sso.defaultRole')}</label>
          <SearchableSelect options={roleOptions} value={cfg.defaultRoleId ?? ''} clearable disabled={!canWrite} ariaLabel={t('settings.sso.defaultRole')}
            placeholder={t('settings.sso.defaultRoleNone')} onChange={v => { const { defaultRoleId: _d, ...rest } = cfg; setCfg(v ? { ...rest, defaultRoleId: v } : rest); }} />
          {err('defaultRoleId')}
          <p className="form-hint">{t('settings.sso.defaultRoleHint')}</p>
        </div>
      </div>

      <div className="form-group">
        <label className="form-label" htmlFor="sso-session-hours">{t('settings.sso.sessionMaxHours')}</label>
        <input id="sso-session-hours" type="number" min={1} max={720} step={1} className="form-input" style={{ maxWidth: 160 }} value={cfg.sessionMaxHours} disabled={!canWrite}
          onChange={e => patch({ sessionMaxHours: Number(e.target.value) })} />
        {err('sessionMaxHours')}
        <p className="form-hint">{t('settings.sso.sessionMaxHoursHint')}</p>
      </div>

      <h4 style={{ margin: '20px 0 4px' }}>{t('settings.sso.mappings')}</h4>
      <p className="form-hint">{t('settings.sso.mappingsHint')}</p>
      {rows.length === 0 ? (
        <div className="empty-state" style={{ padding: 16 }}><p>{t('settings.sso.noMappings')}</p></div>
      ) : (
        <SortableList
          items={rows} getKey={r => String(r.key)} onChange={setRows} disabled={!canWrite} ariaLabel={t('settings.sso.mappings')}
          renderItem={(r, i) => (
            <div className="sso-rule">
              <div>
                <input className="form-input" aria-label={t('settings.sso.group')} placeholder={t('settings.sso.group')} value={r.group} disabled={!canWrite} onChange={e => setRow(r.key, { group: e.target.value })} />
                {err(`mappings.${i}.group`)}
              </div>
              <div>
                <SearchableSelect options={roleOptions} value={r.roleId} disabled={!canWrite} ariaLabel={t('settings.sso.role')} placeholder={t('settings.sso.role')} onChange={v => setRow(r.key, { roleId: v })} />
                {err(`mappings.${i}.roleId`)}
              </div>
              <div>
                <MultiSelect options={routers} value={r.routerIds} disabled={!canWrite} placeholder={t('settings.sso.allRouters')} onChange={v => setRow(r.key, { routerIds: v })} />
                {Object.entries(fieldErrors).filter(([p]) => p.startsWith(`mappings.${i}.routerIds`)).map(([p, m]) => <div key={p} className="form-error" role="alert">{m}</div>)}
              </div>
            </div>
          )}
          renderActions={r => canWrite && (
            <button type="button" className="btn btn-icon" aria-label={t('settings.sso.removeRule', { group: r.group || '…' })} title={t('settings.sso.removeRule', { group: r.group || '…' })} onClick={() => setRows(rows.filter(x => x.key !== r.key))}><Trash2 size={14} /></button>
          )}
        />
      )}
      {canWrite && (
        <button type="button" className="btn btn-secondary btn-sm" style={{ marginTop: 8 }} onClick={() => { setRows([...rows, { key: nextKey, group: '', roleId: '', routerIds: [] }]); setNextKey(nextKey + 1); }}>
          <Plus size={14} /> {t('settings.sso.addRule')}
        </button>
      )}

      {error && <div className="form-error" role="alert" style={{ marginTop: 12 }}>{error}</div>}
      {notice && <div className="notice-info" role="status" style={{ marginTop: 12 }}>{notice}</div>}
      <div style={{ marginTop: 16, display: 'flex', gap: 8 }}>
        <button type="button" className="btn btn-primary" disabled={busy || !canWrite} title={canWrite ? undefined : 'Required permission: settings:write'} onClick={save}><Save size={15} /> {t('settings.sso.save')}</button>
        <button type="button" className="btn btn-secondary" disabled={busy || !canWrite || !cfg.issuer} onClick={test}><Zap size={15} /> {t('settings.sso.test')}</button>
      </div>
    </section>
  );
}
