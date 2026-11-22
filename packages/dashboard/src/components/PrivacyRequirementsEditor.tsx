import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { X } from 'lucide-react';
import { Link } from 'react-router-dom';
import type { PrivacyRequirements, RouterPrivacyDiagnostics } from '@routerly/shared';
import { claimText } from './PrivacyMetadataEditor';

const REGION_RE = /^[a-z0-9-]{2,32}$/;

/** What to send: blanks stripped; null (clears on update, omitted on create) when nothing is required. */
export function privacyRequirementsForSave(v: PrivacyRequirements | undefined): PrivacyRequirements | null {
  if (!v) return null;
  const out: PrivacyRequirements = {
    ...(v.zeroRetention ? { zeroRetention: true } : {}),
    ...(v.noTraining ? { noTraining: true } : {}),
    ...(v.regions && v.regions.length > 0 ? { regions: v.regions } : {}),
    ...(v.verifiedOnly ? { verifiedOnly: true } : {}),
  };
  return Object.keys(out).length > 0 ? out : null;
}

/** One-line summary of a requirement set. */
export function privacyRequirementsText(t: TFunction, v: PrivacyRequirements | null | undefined): string {
  const parts = [
    v?.zeroRetention && t('privacy.requirements.zeroRetention'),
    v?.noTraining && t('privacy.requirements.noTraining'),
    v?.regions?.length && `${t('privacy.requirements.regions')}: ${v.regions.join(', ')}`,
    v?.verifiedOnly && t('privacy.requirements.verifiedOnly'),
  ].filter(Boolean);
  return parts.length ? parts.join(' · ') : t('privacy.requirements.none');
}

interface Props {
  value: PrivacyRequirements | undefined;
  onChange: (v: PrivacyRequirements) => void;
  readOnly?: boolean;
}

export function PrivacyRequirementsEditor({ value, onChange, readOnly = false }: Props) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState('');
  const [err, setErr] = useState('');
  const v: PrivacyRequirements = value ?? {};
  const regions = v.regions ?? [];

  function addRegion() {
    const r = draft.trim();
    if (r === '') { setErr(''); return; }
    if (!REGION_RE.test(r)) { setErr(t('privacy.errors.regionInvalid')); return; }
    setErr('');
    setDraft('');
    if (!regions.includes(r)) onChange({ ...v, regions: [...regions, r] });
  }

  const check = (key: 'zeroRetention' | 'noTraining' | 'verifiedOnly') => (
    <label style={{ display: 'flex', alignItems: 'flex-start', gap: 8, fontSize: '0.875rem', cursor: readOnly ? 'default' : 'pointer' }}>
      <input type="checkbox" checked={Boolean(v[key])} disabled={readOnly}
        onChange={e => onChange({ ...v, [key]: e.target.checked })}
        style={{ width: 15, height: 15, marginTop: 3, accentColor: 'var(--primary)' }} />
      <span>
        {t(`privacy.requirements.${key}`)}
        <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)' }}>{t(`privacy.requirements.${key}Hint`)}</span>
      </span>
    </label>
  );

  return (
    <div className="form-group" data-testid="privacy-requirements-editor">
      <label className="form-label" style={{ marginBottom: 6 }}>{t('privacy.requirements.title')}</label>
      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 4 }}>{t('privacy.requirements.hint')}</p>
      <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 4 }}>{t('privacy.requirements.impact')}</p>
      <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: 12 }}>{t('privacy.disclaimer')}</p>
      <div style={{ background: 'var(--surface-active)', border: '1px solid var(--border)', borderRadius: 8, padding: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
        {check('zeroRetention')}
        {check('noTraining')}
        <div>
          <span style={{ fontSize: '0.875rem' }}>{t('privacy.requirements.regions')}</span>
          <span style={{ display: 'block', fontSize: '0.75rem', color: 'var(--text-muted)', marginBottom: 6 }}>{t('privacy.requirements.regionsHint')}</span>
          {regions.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginBottom: 8 }}>
              {regions.map(r => (
                <span key={r} className="badge badge-neutral" style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontFamily: 'monospace' }}>
                  {r}
                  {!readOnly && (
                    <button type="button" aria-label={t('privacy.requirements.removeRegion', { region: r })}
                      onClick={() => { const next = regions.filter(x => x !== r); onChange(next.length ? { ...v, regions: next } : (({ regions: _d, ...rest }) => rest)(v)); }}
                      style={{ background: 'none', border: 'none', padding: 0, cursor: 'pointer', color: 'inherit', display: 'inline-flex' }}>
                      <X size={12} />
                    </button>
                  )}
                </span>
              ))}
            </div>
          )}
          {!readOnly && (
            <div style={{ display: 'flex', gap: 8, maxWidth: 360 }}>
              <input className="form-input" aria-label={t('privacy.requirements.regions')} value={draft} maxLength={32}
                placeholder={t('privacy.requirements.regionsPlaceholder')}
                onChange={e => { setDraft(e.target.value); setErr(''); }}
                onBlur={addRegion}
                onKeyDown={e => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); addRegion(); } }} />
              <button type="button" className="btn btn-secondary btn-sm" onClick={addRegion}>{t('privacy.requirements.addRegion')}</button>
            </div>
          )}
          {err && <div role="alert" style={{ fontSize: '0.72rem', color: 'var(--danger)', marginTop: 4 }}>{err}</div>}
        </div>
        {check('verifiedOnly')}
      </div>
    </div>
  );
}

const TH: React.CSSProperties = { textAlign: 'left', fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)', padding: '6px 10px', borderBottom: '1px solid var(--border)' };
const TD: React.CSSProperties = { padding: '8px 10px', fontSize: '0.82rem', verticalAlign: 'top', borderBottom: '1px solid var(--border)' };

/** Per-destination eligibility from GET /api/routers/:id/privacy, with its own loading and error states. */
export function PrivacyEligibilityTable({ diag, loading, error }: { diag: RouterPrivacyDiagnostics | null; loading: boolean; error: string }) {
  const { t } = useTranslation();
  if (loading) return <div className="loading-center" style={{ padding: 16 }}><div className="spinner" /></div>;
  if (error) return <div className="form-error" role="alert">{error}</div>;
  if (!diag) return null;
  const { requirements, destinations, passthrough, summary } = diag;
  return (
    <div data-testid="privacy-eligibility">
      <div style={{ fontSize: '0.8rem', fontWeight: 600, marginBottom: 6 }}>{t('privacy.eligibility.title')}</div>
      <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 8 }}>{t('privacy.eligibility.intro')}</p>
      {requirements.active && summary && summary.candidates > 0 && (
        summary.blocking ? (
          <div className="form-error" role="alert" data-testid="privacy-blocking" style={{ marginBottom: 8 }}>
            <strong>{t('privacy.eligibility.blockingTitle')}</strong> {t('privacy.eligibility.blocking')}
          </div>
        ) : (
          <div className="notice-info" data-testid="privacy-summary" style={{ marginBottom: 8, fontSize: '0.82rem' }}>
            {t('privacy.eligibility.summary', { eligible: summary.eligibleCandidates, total: summary.candidates })}
            {summary.otherExcluded > 0 && <> {t('privacy.eligibility.otherExcluded', { count: summary.otherExcluded })}</>}
          </div>
        )
      )}
      {!requirements.active ? (
        <div style={{ fontSize: '0.82rem', color: 'var(--text-muted)', padding: '10px 14px', background: 'var(--surface-active)', border: '1px dashed var(--border)', borderRadius: 8 }}>
          {t('privacy.eligibility.inactive')}
        </div>
      ) : (
        <>
          <p style={{ fontSize: '0.78rem', color: 'var(--text-secondary)', marginBottom: 8 }}>
            {t('privacy.eligibility.effective')}: <strong>{privacyRequirementsText(t, requirements.effective)}</strong>
          </p>
          {passthrough && (
            <div className="form-error" role="alert" style={{ marginBottom: 8, background: 'rgba(245,158,11,0.10)', color: '#b45309', borderColor: 'rgba(245,158,11,0.25)' }}>
              {t('privacy.eligibility.passthrough')}
            </div>
          )}
          {destinations.length === 0 ? (
            <div className="empty-state" style={{ padding: 16, fontSize: '0.85rem' }}>{t('privacy.eligibility.empty')}</div>
          ) : (
            <div style={{ overflowX: 'auto', border: '1px solid var(--border)', borderRadius: 8 }}>
              <table style={{ width: '100%', borderCollapse: 'collapse' }}>
                <thead>
                  <tr>
                    <th style={TH}>{t('privacy.eligibility.destination')}</th>
                    <th style={TH}>{t('privacy.eligibility.roleCol')}</th>
                    <th style={TH}>{t('privacy.eligibility.status')}</th>
                    <th style={TH}>{t('privacy.eligibility.reasons')}</th>
                    <th style={TH}>{t('privacy.eligibility.claims')}</th>
                    <th style={TH}>{t('privacy.eligibility.fix')}</th>
                  </tr>
                </thead>
                <tbody>
                  {destinations.map((d, i) => (
                    <tr key={`${d.role}-${d.routerId ?? ''}-${d.modelId}-${i}`}>
                      <td style={{ ...TD, fontFamily: 'monospace' }}>{d.modelId}{d.routerId && <span style={{ color: 'var(--text-muted)' }}> ({d.routerId})</span>}</td>
                      <td style={TD}>{t(`privacy.eligibility.role.${d.role}`)}</td>
                      <td style={TD}><span className={`badge ${d.eligible ? 'badge-success' : 'badge-error'}`}>{t(d.eligible ? 'privacy.eligibility.eligible' : 'privacy.eligibility.excluded')}</span></td>
                      <td style={TD}>{d.reasons.length === 0 ? '—' : d.reasons.map(r => <div key={r}>{t(`privacy.reason.${r}`)}</div>)}</td>
                      <td style={TD}>
                        {(['retention', 'training', 'region'] as const).map(p => {
                          const c = d.claims[p];
                          return (
                            <div key={p} style={{ color: c ? 'var(--text-primary)' : 'var(--text-muted)' }}>
                              <span style={{ color: 'var(--text-muted)' }}>{t(`privacy.property.${p}`)}: </span>
                              {c ? <>{claimText(t, p, c)}{c.expired && <span style={{ color: 'var(--danger)' }}> · {t('privacy.eligibility.expired')}</span>}</> : t('privacy.eligibility.unknownClaim')}
                            </div>
                          );
                        })}
                      </td>
                      <td style={TD}>
                        {d.eligible ? '—' : (
                          <Link to={`/dashboard/models/${encodeURIComponent(d.modelId)}`}>{t('privacy.eligibility.declare')}</Link>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </>
      )}
    </div>
  );
}
