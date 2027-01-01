import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Link } from 'react-router-dom';
import { Plus, ShieldOff, KeyRound, Edit2, Eye, Power, PowerOff, Trash2 } from 'lucide-react';
import { ssoTypeOf } from '@routerly/shared';
import type { SsoProviderView } from '@routerly/shared';
import { getSsoProviders, updateSsoProvider, deleteSsoProvider, getLocalLogin, setLocalLogin, type LocalLoginState } from '../api';
import { useAuth } from '../AuthContext';
import { useRowLink } from '../hooks/useRowLink';
import { testOutcomeText } from '../utils/apiErrorText';
import { RowAction } from '../components/RowAction';
import { ConfirmDialog } from '../components/ConfirmDialog';
import { EmptyState } from '../components/EmptyState';
import { Toggle } from '../components/Toggle';
import { SsoTypeIcon } from '../components/SsoTypeIcon';

const NEW = '/dashboard/settings/access/new';
const pageOf = (p: SsoProviderView) => `/dashboard/settings/access/${encodeURIComponent(p.id)}`;

/** Settings › Access: the sign-in systems (single sign-on) and the "only SSO" switch. Twin: IntegrationsPage (list, `RowAction` icons, row click, own pages for create and edit). */
export function AccessPage() {
  const { t, i18n } = useTranslation();
  const { can } = useAuth();
  const rowLink = useRowLink();
  const canRead = can('settings:read');
  const canManage = can('settings:write');
  const [providers, setProviders] = useState<SsoProviderView[] | null>(null);
  const [local, setLocal] = useState<LocalLoginState | null>(null);
  const [error, setError] = useState('');
  const [pendingDelete, setPendingDelete] = useState<SsoProviderView | null>(null);
  const [confirmOnlySso, setConfirmOnlySso] = useState(false);

  useEffect(() => {
    if (!canRead) return;
    getSsoProviders().then(setProviders).catch(e => { setProviders([]); setError(e instanceof Error ? e.message : t('access.errors.loadFailed')); });
    getLocalLogin().then(setLocal).catch(() => { /* the card stays hidden */ });
  }, [canRead]);

  const reload = () => { getSsoProviders().then(setProviders).catch(() => { /* keep what we have */ }); getLocalLogin().then(setLocal).catch(() => { /* same */ }); };

  async function toggleEnabled(p: SsoProviderView) {
    try { await updateSsoProvider(p.id, { enabled: !p.enabled }); setError(''); reload(); }
    catch (e) { setError(e instanceof Error ? e.message : t('access.errors.saveFailed')); }
  }

  async function remove(p: SsoProviderView) {
    setPendingDelete(null);
    try { await deleteSsoProvider(p.id); setError(''); reload(); }
    catch (e) { setError(e instanceof Error ? e.message : t('access.errors.deleteFailed')); }
  }

  async function applyLocal(v: 'enabled' | 'disabled') {
    setConfirmOnlySso(false);
    try { setLocal(await setLocalLogin(v)); setError(''); }
    catch (e) { setError(e instanceof Error ? e.message : t('access.errors.saveFailed')); }
  }

  const when = (iso: string) => new Date(iso).toLocaleString(i18n.language);

  if (!canRead) return <div className="empty-state"><ShieldOff size={40} /><p>{t('access.noPermission')}</p></div>;
  if (providers === null) return <div className="loading-center"><div className="spinner" /></div>;

  const onlySso = local?.localLogin === 'disabled';
  const blocked = !onlySso && local ? !local.canDisable : false;

  return (
    <div>
      <div className="toolbar">
        <p style={{ margin: 0, color: 'var(--text-secondary)', fontSize: '0.875rem', flex: 1 }}>{t('access.intro')}</p>
        {canManage
          ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('access.add')}</Link>
          : <span className="badge-note">{t('access.readOnly')}</span>}
      </div>
      {error && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{error}</div>}

      {local && (
        <section className="card" style={{ marginBottom: 20 }} aria-labelledby="access-local-title">
          <h3 id="access-local-title" className="card-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {t('access.local.title')}
            <span className={`badge ${onlySso ? 'badge-neutral' : 'badge-success'}`}>{onlySso ? t('access.local.off') : t('access.local.on')}</span>
          </h3>
          <Toggle checked={onlySso} disabled={!canManage || blocked}
            onChange={v => (v ? setConfirmOnlySso(true) : void applyLocal('enabled'))}
            label={t('access.local.toggle')} hint={t('access.local.toggleHint')} />
          {blocked && <p className="form-hint" role="note" style={{ marginTop: 8 }}>{t(`access.local.reason.${local.reasonField ?? 'providers'}`)}</p>}
          {onlySso && <p className="form-hint" style={{ marginTop: 8 }}>{t('access.local.recovery')} <code>routerly auth local-login enable --recovery</code></p>}
        </section>
      )}

      {providers.length === 0 ? (
        <EmptyState icon={<KeyRound size={40} />} title={t('access.emptyTitle')} description={t('access.empty')}
          actions={canManage ? <Link to={NEW} className="btn btn-primary"><Plus size={15} /> {t('access.add')}</Link> : undefined} />
      ) : (
        <div className="table-wrap" style={{ overflowX: 'auto' }}>
          <table style={{ minWidth: 760 }}>
            <thead>
              <tr>
                <th>{t('access.columns.name')}</th>
                <th>{t('access.columns.type')}</th>
                <th>{t('access.columns.state')}</th>
                <th>{t('access.columns.accounts')}</th>
                <th>{t('access.columns.lastTest')}</th>
                <th></th>
              </tr>
            </thead>
            <tbody>
              {providers.map(p => (
                <tr key={p.id} {...rowLink(pageOf(p))}>
                  <td style={{ minWidth: 170, maxWidth: 260, overflowWrap: 'break-word' }}>
                    <div><Link to={pageOf(p)}><strong style={{ color: 'var(--text-primary)' }}>{p.label}</strong></Link></div>
                    <code style={{ fontSize: '0.75rem', color: 'var(--text-muted)' }}>{p.id}</code>
                  </td>
                  <td><span style={{ display: 'inline-flex', alignItems: 'center', gap: 6 }}><SsoTypeIcon type={p.type} /> {t(`access.type.${p.type}.name`, { defaultValue: ssoTypeOf(p.type)?.name ?? p.type })}</span></td>
                  <td><span className={`badge ${p.enabled ? 'badge-success' : 'badge-neutral'}`}>{p.enabled ? t('access.state.enabled') : t('access.state.disabled')}</span></td>
                  <td>{p.linkedAccounts}</td>
                  <td>{!p.lastTest
                    ? <span className="badge-note">{t('access.test.never')}</span>
                    : <span title={testOutcomeText(p.lastTest)}><span className={`badge ${p.lastTest.ok ? 'badge-success' : 'badge-error'}`}>{p.lastTest.ok ? t('access.test.ok') : t('access.test.failed')}</span> <span className="badge-note">{when(p.lastTest.at)}</span></span>}</td>
                  <td className="cell-actions" onClick={e => e.stopPropagation()}>
                    {canManage ? (
                      <>
                        <RowAction to={pageOf(p)} icon={<Edit2 size={14} />} label={t('access.edit')} name={`${t('access.edit')} ${p.label}`} />
                        <RowAction onClick={() => void toggleEnabled(p)} icon={p.enabled ? <PowerOff size={14} /> : <Power size={14} />}
                          label={p.enabled ? t('access.disable') : t('access.enable')} name={`${p.enabled ? t('access.disable') : t('access.enable')} ${p.label}`} />
                        <RowAction danger onClick={() => setPendingDelete(p)} icon={<Trash2 size={14} />} label={t('access.delete')} name={`${t('access.delete')} ${p.label}`} />
                      </>
                    ) : (
                      <RowAction to={pageOf(p)} icon={<Eye size={14} />} label={t('access.view')} name={`${t('access.view')} ${p.label}`} />
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {pendingDelete && (
        <ConfirmDialog message={t('access.confirmDelete', { name: pendingDelete.label, count: pendingDelete.linkedAccounts })} confirmLabel={t('access.delete')}
          onConfirm={() => void remove(pendingDelete)} onCancel={() => setPendingDelete(null)} />
      )}
      {confirmOnlySso && (
        <ConfirmDialog message={t('access.local.confirm', { systems: providers.filter(p => p.enabled && p.lastTest?.ok).map(p => p.label).join(', ') })} confirmLabel={t('access.local.confirmLabel')}
          onConfirm={() => void applyLocal('disabled')} onCancel={() => setConfirmOnlySso(false)} />
      )}
    </div>
  );
}
