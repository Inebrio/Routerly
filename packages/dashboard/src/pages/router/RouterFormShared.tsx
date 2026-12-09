import React, { useState } from 'react';
import { flushSync } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Copy, Check, ArrowRight } from 'lucide-react';
import { createRouter, type RouterKind } from '../../api';
import { useAuth } from '../../AuthContext';
import { useUnsavedChanges, UnsavedChangesModal } from '../../hooks/useUnsavedChanges';
import { writeToClipboard } from '../../utils/clipboard';
import { DEFAULT_ROUTER_TIMEOUT_MS, RECOMMENDED_LOCAL_TIMEOUT_MS, isLowTimeoutMs } from '@routerly/shared';
import { AdvancedSettings } from '../../components/AdvancedSettings';
import { Toggle } from '../../components/Toggle';
import { RouterCacheLimits } from '../../components/RouterCacheLimits';

/**
 * Fields shared by every router-creation form (name + advanced settings).
 * Kind-specific fields (e.g. Passthrough's path) are rendered by the caller
 * as `children`, between the name field and the advanced-settings block.
 */
export interface CommonFormState {
  name: string;
  timeoutMs: string;
  traceContent: boolean;
  /** Quota models go last (ROUT-1059): on by default for new routers of kind router, shown as a primary setting. */
  quotaLastResort: boolean;
  /** Kind router only, off by default; sent only when on (ROUT-1071). */
  inhibitCacheRewrites: boolean;
  inhibitCostlierModels: boolean;
}

export function useCommonRouterForm() {
  return useState<CommonFormState>({
    name: '',
    timeoutMs: String(DEFAULT_ROUTER_TIMEOUT_MS),
    traceContent: false,
    quotaLastResort: true,
    inhibitCacheRewrites: false,
    inhibitCostlierModels: false,
  });
}

interface RouterCreateFormProps {
  kind: RouterKind;
  /** Extra fields to merge into the creation payload (e.g. `{ slug }` for Passthrough). */
  buildExtraPayload: () => Record<string, unknown>;
  /** Where to send the user once the router exists (after any token reveal). */
  afterCreatePath: (routerId: string) => string;
  submitLabel: string;
  /** Kind-specific fields, rendered between the name field and advanced settings. */
  children?: React.ReactNode;
}

export function RouterCreateForm({ kind, buildExtraPayload, afterCreatePath, submitLabel, children }: RouterCreateFormProps) {
  const { t } = useTranslation();
  const { can } = useAuth();
  const navigate = useNavigate();
  const [common, setCommon] = useCommonRouterForm();
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  const [revealedToken, setRevealedToken] = useState<{ token: string; routerId: string } | null>(null);
  const [copied, setCopied] = useState(false);

  const isDirty = common.name !== '';
  const { isBlocked, proceed, reset } = useUnsavedChanges(isDirty && !revealedToken);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    setErr('');
    setSaving(true);
    try {
      const payload = {
        name: common.name,
        ...(kind !== 'router' ? { kind } : {}),
        models: [],
        timeoutMs: parseInt(common.timeoutMs),
        traceContent: common.traceContent,
        ...(kind === 'router' ? {
          quotaLastResort: common.quotaLastResort,
          ...(common.inhibitCacheRewrites ? { inhibitCacheRewrites: true } : {}),
          ...(common.inhibitCostlierModels ? { inhibitCostlierModels: true } : {}),
        } : {}),
        ...buildExtraPayload(),
      };
      const proj = await createRouter(payload);
      if (proj.token) {
        setRevealedToken({ token: proj.token, routerId: proj.id });
      } else {
        // Reset so isDirty becomes false, and flush synchronously — the
        // blocker reads isDirty from a ref updated by an effect, and a plain
        // setState wouldn't flush before the navigate() call right below,
        // leaving the blocker armed and trapping the app's own redirect.
        flushSync(() => setCommon(f => ({ ...f, name: '' })));
        navigate(afterCreatePath(proj.id));
      }
    } catch (err) {
      setErr(err instanceof Error ? err.message : t('routers.general.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  async function copyToken(token: string) {
    setErr('');
    try {
      await writeToClipboard(token);
      setCopied(true);
      setTimeout(/* v8 ignore next */ () => setCopied(false), 2000);
    } catch { setErr(t('routers.general.errors.copyFailed')); }
  }

  if (revealedToken) {
    return (
      <div style={{ maxWidth: 480 }}>
        {err && <div className="form-error" role="alert" style={{ marginBottom: 16 }}>{err}</div>}
        <div style={{ display: 'flex', gap: 10, padding: '10px 14px', marginBottom: 16, background: 'color-mix(in srgb, var(--color-warning, #f59e0b) 10%, transparent)', border: '1px solid color-mix(in srgb, var(--color-warning, #f59e0b) 40%, transparent)', borderRadius: 8 }}>
          <span style={{ fontSize: '1rem', flexShrink: 0 }}>⚠️</span>
          <p style={{ margin: 0, fontSize: '0.82rem', lineHeight: 1.55, color: 'var(--text-primary)' }}>
            <strong>{t('routers.general.tokenReveal.saveNow')}</strong> {t('routers.general.tokenReveal.saveNowHint')}
          </p>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
          <div className="token-box" dir="ltr" style={{ flex: 1, margin: 0, wordBreak: 'break-all', fontSize: '0.8rem', minWidth: 0 }}>
            {revealedToken.token}
          </div>
          <button type="button" className="btn btn-secondary" onClick={() => copyToken(revealedToken.token)} style={{ flexShrink: 0 }}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
            {copied ? t('routers.general.tokenReveal.copied') : t('routers.general.tokenReveal.copy')}
          </button>
        </div>

        <button
          type="button"
          className="btn btn-primary"
          style={{ marginTop: 14, display: 'flex', alignItems: 'center', gap: 6 }}
          onClick={() => navigate(afterCreatePath(revealedToken.routerId))}
        >
          {t('routers.general.tokenReveal.goToRouter')} <ArrowRight size={15} />
        </button>
      </div>
    );
  }

  return (
    <>
      <form onSubmit={handleSubmit} style={{ maxWidth: 480 }}>
        {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

        <div className="form-group">
          <label className="form-label">{t('routers.general.form.routerName')}</label>
          <input
            className="form-input"
            value={common.name}
            onChange={e => setCommon(f => ({ ...f, name: e.target.value }))}
            placeholder={t('routers.general.form.routerNamePlaceholder')}
            required
          />
        </div>

        {children}

        {kind === 'router' && (
          <div className="form-group">
            <label className="form-label">{t('routers.general.form.quotaLastResort')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t('routers.general.form.quotaLastResortHint')}
            </p>
            <Toggle
              checked={common.quotaLastResort}
              onChange={quotaLastResort => setCommon(f => ({ ...f, quotaLastResort }))}
              label={t('routers.general.form.quotaLastResortToggle')}
            />
          </div>
        )}

        <AdvancedSettings>
            <div style={{ marginTop: 16 }}>
              <div className="form-group">
                <label className="form-label">{t('routers.general.form.ttftTimeout')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                  {t('routers.general.form.ttftTimeoutHint')}
                </p>
                <input
                  className="form-input"
                  type="number"
                  value={common.timeoutMs}
                  onChange={e => setCommon(f => ({ ...f, timeoutMs: e.target.value }))}
                  min={0}
                  step={100}
                />
                {kind === 'router' && isLowTimeoutMs(parseInt(common.timeoutMs)) && (
                  <p style={{ fontSize: '0.8rem', color: 'var(--warning, #b45309)', marginTop: 6 }}>
                    {t('routers.general.form.ttftTimeoutLocalWarning', { recommended: RECOMMENDED_LOCAL_TIMEOUT_MS })}
                  </p>
                )}
              </div>

              <div className="form-group">
                <label className="form-label">{t('routers.general.form.traceContent')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                  {t('routers.general.form.traceContentHint')}
                </p>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={common.traceContent}
                    disabled={!can('trace:capture')}
                    onChange={e => setCommon(f => ({ ...f, traceContent: e.target.checked }))}
                    style={{ width: 14, height: 14, accentColor: 'var(--primary)', cursor: 'pointer' }}
                  />
                  {t('routers.general.form.capturePromptsAndAnswers')}
                </label>
                {!can('trace:capture') && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('traceContent.noPermission')}</p>}
              </div>

              {kind === 'router' && (
                <RouterCacheLimits
                  inhibitCacheRewrites={common.inhibitCacheRewrites}
                  inhibitCostlierModels={common.inhibitCostlierModels}
                  onChange={patch => setCommon(f => ({ ...f, ...patch }))}
                  canWrite
                  canManageOptimizers={can('optimizers:manage')}
                />
              )}
            </div>
        </AdvancedSettings>

        <div style={{ marginTop: 24 }}>
          <button type="submit" className="btn btn-primary" disabled={saving}>
            {saving ? <span className="spinner" /> : submitLabel}
          </button>
        </div>
      </form>

      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
