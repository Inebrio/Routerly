import React from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import type { PrivacyClaim, PrivacyMetadata, PrivacyProperty } from '@routerly/shared';
import { SearchableSelect } from './SearchableSelect';

const PROPERTIES: PrivacyProperty[] = ['retention', 'training', 'region'];
const VALUES: Record<'retention' | 'training', string[]> = { retention: ['zero', 'retained'], training: ['excluded', 'used'] };
const REGION_RE = /^[a-z0-9-]{2,32}$/;
const REFERENCE_MAX = 500;

type Claim = PrivacyClaim<string>;

const today = () => new Date().toISOString().slice(0, 10);
const validDate = (s: string) => s !== '' && !Number.isNaN(Date.parse(s));

/** Error message key of one declared claim, or null. */
function claimError(prop: PrivacyProperty, c: Claim): { field: 'value' | 'verifiedAt' | 'expiresAt' | 'reference'; key: string } | null {
  if (prop === 'region' && !REGION_RE.test(c.value)) return { field: 'value', key: 'privacy.errors.region' };
  if (!c.verifiedAt) return { field: 'verifiedAt', key: 'privacy.errors.verifiedAtRequired' };
  if (!validDate(c.verifiedAt)) return { field: 'verifiedAt', key: 'privacy.errors.verifiedAtInvalid' };
  if (c.expiresAt && !validDate(c.expiresAt)) return { field: 'expiresAt', key: 'privacy.errors.expiresAtInvalid' };
  if ((c.reference ?? '').length > REFERENCE_MAX) return { field: 'reference', key: 'privacy.errors.referenceTooLong' };
  return null;
}

/** True when the server would reject this metadata. Parents use it to block save. */
export function privacyMetadataInvalid(v: PrivacyMetadata | undefined): boolean {
  return PROPERTIES.some(p => { const c = v?.[p] as Claim | undefined; return c !== undefined && claimError(p, c) !== null; });
}

/** What to send: undefined/empty becomes null (clears on update, omitted on create), blanks are stripped. */
export function privacyForSave(v: PrivacyMetadata | undefined): PrivacyMetadata | null {
  const out: Record<string, Claim> = {};
  for (const p of PROPERTIES) {
    const c = v?.[p] as Claim | undefined;
    if (!c) continue;
    out[p] = { value: c.value, source: c.source, verifiedAt: c.verifiedAt, ...(c.expiresAt ? { expiresAt: c.expiresAt } : {}), ...(c.reference ? { reference: c.reference } : {}) };
  }
  return Object.keys(out).length > 0 ? out as PrivacyMetadata : null;
}

/** "Zero retention (verified, until 2027-01-01)" style text for one claim. */
export function claimText(t: TFunction, prop: PrivacyProperty, c: { value: string; source: string; verifiedAt: string; expiresAt?: string | undefined }): string {
  const value = prop === 'region' ? c.value : t(`privacy.value.${prop}.${c.value}`);
  const until = c.expiresAt ? `, ${t('privacy.eligibility.expires', { date: c.expiresAt.slice(0, 10) })}` : '';
  return `${value} (${t(`privacy.source.${c.source}`)}${until})`;
}

const HEAD: React.CSSProperties = { fontSize: '0.72rem', fontWeight: 600, textTransform: 'uppercase', letterSpacing: '0.05em', color: 'var(--text-muted)' };
const SUB: React.CSSProperties = { fontSize: '0.75rem', color: 'var(--text-secondary)', marginBottom: 4, display: 'block' };
const HINT: React.CSSProperties = { fontSize: '0.7rem', color: 'var(--text-muted)', marginTop: 4 };
const ERR: React.CSSProperties = { fontSize: '0.72rem', color: 'var(--danger)', marginTop: 4 };

interface Props {
  /** undefined until the operator touches the editor. */
  value: PrivacyMetadata | undefined;
  onChange: (v: PrivacyMetadata) => void;
  readOnly?: boolean;
  /** Model form: what each unset property inherits from the connection. */
  inherited?: PrivacyMetadata | undefined;
  showInherited?: boolean;
}

export function PrivacyMetadataEditor({ value, onChange, readOnly = false, inherited, showInherited = false }: Props) {
  const { t } = useTranslation();

  function setClaim(prop: PrivacyProperty, next: Claim | undefined) {
    const copy: Record<string, Claim> = { ...(value as Record<string, Claim> | undefined) };
    if (next) copy[prop] = next; else delete copy[prop];
    onChange(copy as PrivacyMetadata);
  }
  // First value of a property comes with sensible defaults so the row is valid straight away.
  const setValue = (prop: PrivacyProperty, v: string, c: Claim | undefined) =>
    setClaim(prop, v === '' ? undefined : { source: 'operator', verifiedAt: today(), ...c, value: v });
  const patch = (prop: PrivacyProperty, c: Claim, p: Partial<Claim>) => {
    const next: Claim = { ...c, ...p };
    if (next.expiresAt === '') delete next.expiresAt;
    setClaim(prop, next);
  };

  return (
    <div className="form-group" data-testid="privacy-metadata-editor">
      <label className="form-label" style={{ marginBottom: 6 }}>{t('privacy.title')}</label>
      <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 4 }}>{t('privacy.metadata.hint')} {t('privacy.metadata.usedBy')}</p>
      <p style={{ fontSize: '0.78rem', color: 'var(--text-muted)', marginBottom: 12 }}>{t('privacy.disclaimer')}</p>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
        {PROPERTIES.map(prop => {
          const c = value?.[prop] as Claim | undefined;
          const err = c ? claimError(prop, c) : null;
          const inh = inherited?.[prop] as Claim | undefined;
          const label = t(`privacy.property.${prop}`);
          return (
            <div key={prop} style={{ background: 'var(--surface-active)', border: '1px solid var(--border)', borderRadius: 8, padding: 14 }}>
              <div style={{ ...HEAD, marginBottom: 8 }}>{label}</div>
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))', gap: 10, alignItems: 'start' }}>
                <div>
                  <span style={SUB}>{t('privacy.field.value')}</span>
                  {prop === 'region' ? (
                    <input className="form-input" aria-label={`${label} ${t('privacy.field.value')}`} value={c?.value ?? ''}
                      placeholder={t('privacy.field.regionPlaceholder')} disabled={readOnly} maxLength={32}
                      onChange={e => setValue(prop, e.target.value.trim(), c)} />
                  ) : (
                    <SearchableSelect ariaLabel={`${label} ${t('privacy.field.value')}`} value={c?.value ?? ''} disabled={readOnly}
                      onChange={v => setValue(prop, v, c)}
                      options={[{ value: '', label: t('privacy.value.unknown') }, ...VALUES[prop].map(v => ({ value: v, label: t(`privacy.value.${prop}.${v}`) }))]} />
                  )}
                  {err?.field === 'value' && <div role="alert" style={ERR}>{t(err.key)}</div>}
                </div>
                {c && (
                  <>
                    <div>
                      <span style={SUB}>{t('privacy.field.source')}</span>
                      <SearchableSelect ariaLabel={`${label} ${t('privacy.field.source')}`} value={c.source} disabled={readOnly}
                        onChange={v => patch(prop, c, { source: v as Claim['source'] })}
                        options={(['verified', 'operator'] as const).map(s => ({ value: s, label: t(`privacy.source.${s}`) }))} />
                      <div style={HINT}>{t('privacy.field.sourceHint')}</div>
                    </div>
                    <div>
                      <span style={SUB}>{t('privacy.field.verifiedAt')}</span>
                      <input className="form-input" type="date" aria-label={`${label} ${t('privacy.field.verifiedAt')}`}
                        value={c.verifiedAt.slice(0, 10)} disabled={readOnly}
                        onChange={e => patch(prop, c, { verifiedAt: e.target.value })} />
                      {err?.field === 'verifiedAt' ? <div role="alert" style={ERR}>{t(err.key)}</div> : <div style={HINT}>{t('privacy.field.verifiedAtHint')}</div>}
                    </div>
                    <div>
                      <span style={SUB}>{t('privacy.field.expiresAt')}</span>
                      <input className="form-input" type="date" aria-label={`${label} ${t('privacy.field.expiresAt')}`}
                        value={(c.expiresAt ?? '').slice(0, 10)} disabled={readOnly}
                        onChange={e => patch(prop, c, { expiresAt: e.target.value })} />
                      {err?.field === 'expiresAt'
                        ? <div role="alert" style={ERR}>{t(err.key)}</div>
                        : <div style={HINT}>{t('privacy.field.expiresHint')} <strong>{t('privacy.field.expiresDefault')}</strong></div>}
                    </div>
                    <div style={{ gridColumn: '1 / -1' }}>
                      <span style={SUB}>{t('privacy.field.reference')}</span>
                      <input className="form-input" aria-label={`${label} ${t('privacy.field.reference')}`} value={c.reference ?? ''}
                        placeholder={t('privacy.field.referencePlaceholder')} disabled={readOnly}
                        onChange={e => patch(prop, c, { reference: e.target.value })} />
                      {err?.field === 'reference' ? <div role="alert" style={ERR}>{t(err.key)}</div> : <div style={HINT}>{t('privacy.field.referenceHint')}</div>}
                    </div>
                  </>
                )}
              </div>
              {showInherited && !c && (
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 8 }}>
                  {inh ? t('privacy.metadata.inherited', { value: claimText(t, prop, inh) }) : t('privacy.metadata.inheritedNone')}
                </div>
              )}
              {showInherited && c && inh && (
                <div style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 8 }}>{t('privacy.metadata.inheritedOverride', { value: claimText(t, prop, inh) })}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
