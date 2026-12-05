import React, { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Route, Shuffle, Plug } from 'lucide-react';
import { updateRouter, deleteTraceContent, getNotificationChannels, type RouterKind, type RedactedChannel } from '../../api';
import { useAuth } from '../../AuthContext';
import { useRouter } from './RouterLayout';
import { useUnsavedChanges, UnsavedChangesModal } from '../../hooks/useUnsavedChanges';
import { FormField } from '../../components/FormField';
import { Toggle } from '../../components/Toggle';
import { ReadOnlyFieldset } from '../../components/ProfileDraftControls';
import { DEFAULT_ROUTER_TIMEOUT_MS, RECOMMENDED_LOCAL_TIMEOUT_MS, slowProviderTimeoutWarning } from '@routerly/shared';
import { AdvancedSettings } from '../../components/AdvancedSettings';
import { DOCS_BASE } from '../connectShared';

// Kind is fixed at creation time; the General tab only ever displays it.
const KIND_ICON: Record<RouterKind, typeof Route> = {
  router: Route,
  orchestrator: Shuffle,
  passthrough: Plug,
};

const TOOL_LOOP_DOCS = `${DOCS_BASE}concepts/routing#same-model-during-tool-use-keepmodelintoolloop`;

/** Threshold field of the quota token alert (ROUT-1062): a whole number of tokens, at least 1. */
function parseAlertTokens(value: string): number | null {
  const n = Number(value.trim());
  return value.trim() !== '' && Number.isInteger(n) && n >= 1 ? n : null;
}

// Editing an existing router only — creation lives in RouterFormRouter /
// RouterFormOrchestrator / RouterFormPassthrough, one dedicated form per kind.
export function RouterGeneralTab() {
  const { t } = useTranslation();
  const { router, setRouter } = useRouter();

  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState('');
  // Error of the alert threshold, shown under its field. `attempt` reopens Advanced settings on every refused save.
  const [alertError, setAlertError] = useState({ shown: false, attempt: 0 });
  const { can } = useAuth();
  const canWrite = can('router:write');
  // ROUT-1065: letting optimizers rewrite a cached prefix is an optimizer decision.
  const canManageOptimizers = can('optimizers:manage');

  const [form, setForm] = useState({
    name: '',
    timeoutMs: String(DEFAULT_ROUTER_TIMEOUT_MS),
    traceContent: false,
    moderationFallback: false,
    quotaPriority: false,
    quotaLastResort: false,
    keepModelInToolLoop: false,
    allowCacheRewrites: false,
    allowCostlierModels: false,
    notifyChannels: [] as string[],
    quotaAlertEnabled: false,
    quotaAlertTokens: '',
  });

  // External channels the override can target; the list needs notification:write,
  // so without it the fetch is skipped and the section stays hidden.
  const canListChannels = can('notification:write');
  const [channels, setChannels] = useState<RedactedChannel[]>([]);
  useEffect(() => {
    if (!canListChannels) return;
    getNotificationChannels().then(list => setChannels(list.filter(c => c.provider !== 'dashboard'))).catch(() => {});
  }, [canListChannels]);

  useEffect(() => {
    if (router) {
      setForm({
        name: router.name,
        timeoutMs: String(router.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS),
        traceContent: router.traceContent === true,
        moderationFallback: router.moderationFallback === true,
        quotaPriority: router.quotaPriority === true,
        quotaLastResort: router.quotaLastResort === true,
        keepModelInToolLoop: router.keepModelInToolLoop === true,
        allowCacheRewrites: router.allowCacheRewrites === true,
        allowCostlierModels: router.allowCostlierModels === true,
        notifyChannels: router.notifications?.channels ?? [],
        quotaAlertEnabled: router.quotaConsumptionAlert?.enabled === true,
        quotaAlertTokens: router.quotaConsumptionAlert ? String(router.quotaConsumptionAlert.tokensPerHour) : '',
      });
    }
  }, [router]);  

  const isDirty =
    form.name !== (/* v8 ignore next */ router?.name ?? '') ||
    form.timeoutMs !== String(/* v8 ignore next */ router?.timeoutMs ?? DEFAULT_ROUTER_TIMEOUT_MS) ||
    form.traceContent !== (/* v8 ignore next */ router?.traceContent === true) ||
    form.moderationFallback !== (/* v8 ignore next */ router?.moderationFallback === true) ||
    form.quotaPriority !== (/* v8 ignore next */ router?.quotaPriority === true) ||
    form.quotaLastResort !== (/* v8 ignore next */ router?.quotaLastResort === true) ||
    form.keepModelInToolLoop !== (/* v8 ignore next */ router?.keepModelInToolLoop === true) ||
    form.allowCacheRewrites !== (/* v8 ignore next */ router?.allowCacheRewrites === true) ||
    form.allowCostlierModels !== (/* v8 ignore next */ router?.allowCostlierModels === true) ||
    form.notifyChannels.join() !== (router?.notifications?.channels ?? []).join() ||
    form.quotaAlertEnabled !== (/* v8 ignore next */ router?.quotaConsumptionAlert?.enabled === true) ||
    form.quotaAlertTokens !== (router?.quotaConsumptionAlert ? String(router.quotaConsumptionAlert.tokensPerHour) : '');

  const { isBlocked, proceed, reset } = useUnsavedChanges(isDirty);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (!router) return;
    setErr('');
    // ROUT-1062: absent = keep the saved alert, null = remove it, an object replaces it.
    const alertTokens = parseAlertTokens(form.quotaAlertTokens);
    // An empty field with the alert off removes it; anything else that is not a threshold is refused, never dropped.
    if (alertTokens === null && (form.quotaAlertEnabled || form.quotaAlertTokens.trim() !== '')) {
      setAlertError(e => ({ shown: true, attempt: e.attempt + 1 }));
      return;
    }
    setAlertError(e => ({ ...e, shown: false }));
    const alertChanged = form.quotaAlertEnabled !== (router.quotaConsumptionAlert?.enabled === true)
      || form.quotaAlertTokens !== (router.quotaConsumptionAlert ? String(router.quotaConsumptionAlert.tokensPerHour) : '');
    const nextAlert = alertTokens !== null ? { tokensPerHour: alertTokens, enabled: form.quotaAlertEnabled } : null;
    setSaving(true);
    try {
      const payload = {
        name: form.name,
        ...(router.routingModelId ? { routingModelId: router.routingModelId } : {}),
        models: router.models.map(m => ({ modelId: m.modelId, ...(m.prompt ? { prompt: m.prompt } : {}) })),
        timeoutMs: parseInt(form.timeoutMs),
        traceContent: form.traceContent,
        moderationFallback: form.moderationFallback,
        quotaPriority: form.quotaPriority,
        quotaLastResort: form.quotaLastResort,
        keepModelInToolLoop: form.keepModelInToolLoop,
        allowCostlierModels: form.allowCostlierModels,
        // Sent only by a caller with optimizers:manage: without it the server would refuse the whole save.
        ...(canManageOptimizers ? { allowCacheRewrites: form.allowCacheRewrites } : {}),
        ...(channels.length > 0 ? { notifications: form.notifyChannels.length ? { channels: form.notifyChannels } : null } : {}),
        ...((router.kind ?? 'router') === 'router' && alertChanged ? { quotaConsumptionAlert: nextAlert } : {}),
      };
      await updateRouter(router.id, payload);
      // Update context and reset form so isDirty becomes false — no navigation needed
      const { notifications: _n, quotaConsumptionAlert: storedAlert, ...rest } = router;
      const savedAlert = alertChanged ? nextAlert : storedAlert;
      const updated = { ...rest, ...(savedAlert ? { quotaConsumptionAlert: savedAlert } : {}), name: form.name, timeoutMs: parseInt(form.timeoutMs), traceContent: form.traceContent, moderationFallback: form.moderationFallback, quotaPriority: form.quotaPriority, quotaLastResort: form.quotaLastResort, keepModelInToolLoop: form.keepModelInToolLoop, allowCacheRewrites: canManageOptimizers ? form.allowCacheRewrites : router.allowCacheRewrites === true, allowCostlierModels: form.allowCostlierModels, ...(form.notifyChannels.length ? { notifications: { channels: form.notifyChannels } } : {}) };
      setRouter(updated);
      setForm(f => ({ ...f, name: updated.name, timeoutMs: String(updated.timeoutMs), traceContent: updated.traceContent, moderationFallback: updated.moderationFallback, quotaPriority: updated.quotaPriority, quotaLastResort: updated.quotaLastResort, keepModelInToolLoop: updated.keepModelInToolLoop, allowCacheRewrites: updated.allowCacheRewrites, allowCostlierModels: updated.allowCostlierModels, quotaAlertEnabled: savedAlert?.enabled === true, quotaAlertTokens: savedAlert ? String(savedAlert.tokensPerHour) : '' }));
    } catch (err) {
      setErr(err instanceof Error ? err.message : t('routers.general.errors.saveFailed'));
    } finally {
      setSaving(false);
    }
  }

  if (!router) return null;
  const KindIcon = KIND_ICON[router.kind ?? 'router'];

  return (
    <>
      <form onSubmit={handleSubmit} style={{ maxWidth: 480 }}>
        {err && <div className="form-error" style={{ marginBottom: 16 }}>{err}</div>}

        <div className="form-group">
          <label className="form-label">{t('routers.general.form.kind')}</label>
          <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
            {t('routers.general.form.kindFixedHint')}
          </p>
          <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: '0.9rem', color: 'var(--text-primary)' }}>
            <KindIcon size={16} style={{ color: 'var(--accent)' }} />
            {t(`routers.general.kind.${router.kind ?? 'router'}.label`)}
          </div>
        </div>

        <ReadOnlyFieldset readOnly={!canWrite}>
        <div className="form-group">
          <label className="form-label">{t('routers.general.form.routerName')}</label>
          <input
            className="form-input"
            value={form.name}
            onChange={e => setForm(f => ({ ...f, name: e.target.value }))}
            placeholder={t('routers.general.form.routerNamePlaceholder')}
            required
          />
        </div>
        </ReadOnlyFieldset>

        {/* ROUT-1065: switches stay in the primary section (L13); all only for kind router, like keepModelInToolLoop. */}
        {(router.kind ?? 'router') === 'router' && (
          <>
          {/* The docs link stays outside the read-only fieldset: a reader without router:write can still follow it. */}
          <div className="form-group">
            <label className="form-label">{t('routers.general.form.keepModelInToolLoop')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t('routers.general.form.keepModelInToolLoopHint')}{' '}
              <a href={TOOL_LOOP_DOCS} target="_blank" rel="noopener noreferrer" style={{ color: 'var(--accent)', textDecoration: 'none' }}>
                {t('help.docs.openLink')}
              </a>
            </p>
            <ReadOnlyFieldset readOnly={!canWrite}>
              <Toggle
                checked={form.keepModelInToolLoop}
                disabled={!canWrite}
                onChange={keepModelInToolLoop => setForm(f => ({ ...f, keepModelInToolLoop }))}
                label={t('routers.general.form.keepModelInToolLoopToggle')}
              />
            </ReadOnlyFieldset>
          </div>
          <ReadOnlyFieldset readOnly={!canWrite}>
          <div className="form-group">
            <label className="form-label">{t('routers.general.form.quotaLastResort')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t('routers.general.form.quotaLastResortHint')}
            </p>
            <Toggle
              checked={form.quotaLastResort}
              disabled={!canWrite}
              onChange={quotaLastResort => setForm(f => ({ ...f, quotaLastResort }))}
              label={t('routers.general.form.quotaLastResortToggle')}
            />
          </div>
          <div className="form-group">
            <label className="form-label">{t('routers.general.form.allowCacheRewrites')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t('routers.general.form.allowCacheRewritesHint')}
            </p>
            <Toggle
              checked={form.allowCacheRewrites}
              disabled={!canWrite || !canManageOptimizers}
              onChange={allowCacheRewrites => setForm(f => ({ ...f, allowCacheRewrites }))}
              label={t('routers.general.form.allowCacheRewritesToggle')}
            />
            {!canManageOptimizers && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('routers.general.form.allowCacheRewritesNoPermission')}</p>}
          </div>
          <div className="form-group">
            <label className="form-label">{t('routers.general.form.allowCostlierModels')}</label>
            <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
              {t('routers.general.form.allowCostlierModelsHint')}
            </p>
            <Toggle
              checked={form.allowCostlierModels}
              disabled={!canWrite}
              onChange={allowCostlierModels => setForm(f => ({ ...f, allowCostlierModels }))}
              label={t('routers.general.form.allowCostlierModelsToggle')}
            />
          </div>
          </ReadOnlyFieldset>
          </>
        )}

        <AdvancedSettings key={alertError.attempt} forceOpen={alertError.shown}>
            <ReadOnlyFieldset readOnly={!canWrite}>
            <div style={{ marginTop: 16 }}>
              <div className="form-group">
                <label className="form-label">{t('routers.general.form.ttftTimeout')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                  {t('routers.general.form.ttftTimeoutHint')}
                </p>
                <input
                  className="form-input"
                  type="number"
                  value={form.timeoutMs}
                  onChange={e => setForm(f => ({ ...f, timeoutMs: e.target.value }))}
                  min={0}
                  step={100}
                />
                {slowProviderTimeoutWarning(parseInt(form.timeoutMs), (router?.models ?? []).map(m => m.modelId)) && (
                  <p role="alert" style={{ fontSize: '0.8rem', color: 'var(--warning, #b45309)', marginTop: 6 }}>
                    {t('routers.general.form.ttftTimeoutLocalWarning', { recommended: RECOMMENDED_LOCAL_TIMEOUT_MS })}
                  </p>
                )}
              </div>

              <div className="form-group">
                <label className="form-label">{t('routers.general.form.traceContent')}</label>
                <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                  {t('routers.general.form.traceContentHint')}
                </p>
                <Toggle
                  checked={form.traceContent}
                  disabled={!can('trace:capture')}
                  onChange={traceContent => setForm(f => ({ ...f, traceContent }))}
                  label={t('routers.general.form.capturePromptsAndAnswers')}
                />
                {!can('trace:capture') && <p style={{ fontSize: '0.75rem', color: 'var(--text-muted)', marginTop: 4 }}>{t('traceContent.noPermission')}</p>}
                {can('trace:capture') && router && (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    style={{ marginTop: 8 }}
                    onClick={async () => {
                      if (!window.confirm(t('traceContent.deleteConfirm'))) return;
                      try {
                        const { removed } = await deleteTraceContent({ routerId: router.id });
                        setErr('');
                        window.alert(t('traceContent.deleted', { count: removed }));
                      } catch (e) {
                        setErr(e instanceof Error ? e.message : t('routers.general.errors.saveFailed'));
                      }
                    }}
                  >
                    {t('traceContent.deleteRouter')}
                  </button>
                )}
              </div>

              {/* Orchestrators delegate to their candidate routers; passthrough has one upstream. */}
              {(router.kind ?? 'router') === 'router' && (
                <div className="form-group">
                  <label className="form-label">{t('routers.general.form.moderationFallback')}</label>
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                    {t('routers.general.form.moderationFallbackHint')}
                  </p>
                  <Toggle
                    checked={form.moderationFallback}
                    disabled={!canWrite}
                    onChange={moderationFallback => setForm(f => ({ ...f, moderationFallback }))}
                    label={t('routers.general.form.moderationFallbackToggle')}
                  />
                </div>
              )}

              {(router.kind ?? 'router') === 'router' && (
                <div className="form-group">
                  <label className="form-label">{t('routers.general.form.quotaPriority')}</label>
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                    {t('routers.general.form.quotaPriorityHint')}
                  </p>
                  <Toggle
                    checked={form.quotaPriority}
                    disabled={!canWrite}
                    onChange={quotaPriority => setForm(f => ({ ...f, quotaPriority }))}
                    label={t('routers.general.form.quotaPriorityToggle')}
                  />
                </div>
              )}

              {(router.kind ?? 'router') === 'router' && (
                <>
                  <div className="form-group" style={{ marginBottom: 8 }}>
                    <label className="form-label">{t('routers.general.form.quotaAlert')}</label>
                    <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                      {t('routers.general.form.quotaAlertHint')}
                    </p>
                    <Toggle
                      checked={form.quotaAlertEnabled}
                      disabled={!canWrite}
                      onChange={quotaAlertEnabled => { setAlertError(e => ({ ...e, shown: false })); setForm(f => ({ ...f, quotaAlertEnabled })); }}
                      label={t('routers.general.form.quotaAlertToggle')}
                    />
                  </div>
                  <FormField label={t('routers.general.form.quotaAlertTokens')} error={alertError.shown ? t('routers.general.form.quotaAlertTokensInvalid') : undefined}>
                    {/* step any: the refusal is ours, translated and under the field, not the browser's bubble. */}
                    <input
                      className="form-input"
                      type="number"
                      step="any"
                      value={form.quotaAlertTokens}
                      onChange={e => { const quotaAlertTokens = e.target.value; setAlertError(x => ({ ...x, shown: false })); setForm(f => ({ ...f, quotaAlertTokens })); }}
                    />
                  </FormField>
                </>
              )}

              {channels.length > 0 && (
                <div className="form-group">
                  <label className="form-label">{t('routers.general.form.notificationChannels')}</label>
                  <p style={{ fontSize: '0.8rem', color: 'var(--text-secondary)', marginBottom: 6 }}>
                    {t('routers.general.form.notificationChannelsHint')}
                  </p>
                  {channels.map(c => (
                    <label key={c.id} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.85rem', cursor: 'pointer', marginBottom: 4 }}>
                      <input
                        type="checkbox"
                        checked={form.notifyChannels.includes(c.id)}
                        onChange={e => setForm(f => ({
                          ...f,
                          notifyChannels: e.target.checked ? [...f.notifyChannels, c.id] : f.notifyChannels.filter(id => id !== c.id),
                        }))}
                        style={{ width: 14, height: 14, accentColor: 'var(--primary)', cursor: 'pointer' }}
                      />
                      {c.name ?? c.id} <span style={{ color: 'var(--text-muted)' }}>({c.provider})</span>
                    </label>
                  ))}
                </div>
              )}

            </div>
            </ReadOnlyFieldset>
        </AdvancedSettings>

        {canWrite && (
          <div style={{ marginTop: 24 }}>
            <button type="submit" className="btn btn-primary" disabled={saving || !isDirty}>
              {saving ? <span className="spinner" /> : t('routers.general.form.saveChanges')}
            </button>
          </div>
        )}
      </form>

      {isBlocked && <UnsavedChangesModal onConfirm={proceed} onCancel={reset} />}
    </>
  );
}
