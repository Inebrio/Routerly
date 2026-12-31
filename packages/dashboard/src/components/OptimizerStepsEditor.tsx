import React, { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Download, GripVertical } from 'lucide-react';
import { OPTIMIZER_CATALOG } from '@routerly/shared';
import {
  getLlmLinguaModel,
  installLlmLinguaModel,
  type InstalledOptimizer,
  type LlmLinguaCheckpointState,
  type LlmLinguaModelState,
  type OptimizerId,
  type OptimizerStep,
} from '../api';
import { SearchableSelect } from './SearchableSelect';
import { Toggle } from './Toggle';
import { FormField } from './FormField';
import { AdvancedSettings } from './AdvancedSettings';
import { ReadOnlyContext } from './readOnlyContext';
import { EmptyState } from './EmptyState';

/** Reversibility, said in one word next to the optimizer's name. */
export type OptimizerRow = { id: OptimizerId; enabled: boolean; threshold?: number; model?: string };

/** Configured steps first, in order, then any installed optimizer not yet configured. */
export function mergeOptimizerRows(configured: OptimizerStep[], installed: InstalledOptimizer[]): OptimizerRow[] {
  const configuredIds = new Set(configured.map(s => s.id));
  const extra: OptimizerRow[] = installed.filter(o => !configuredIds.has(o.id)).map(o => ({ id: o.id, enabled: false }));
  return [
    ...configured.map(s => ({
      id: s.id,
      enabled: s.enabled,
      ...(s.threshold != null ? { threshold: s.threshold } : {}),
      ...(s.model ? { model: s.model } : {}),
    })),
    ...extra,
  ];
}

/** Rows worth persisting: enabled, or carrying a threshold the user set. */
export function buildOptimizerSteps(rows: OptimizerRow[]): OptimizerStep[] {
  return rows
    .filter(r => r.enabled || r.threshold != null)
    .map(r => ({
      id: r.id,
      enabled: r.enabled,
      ...(r.threshold != null ? { threshold: r.threshold } : {}),
      ...(r.model ? { model: r.model } : {}),
    }));
}

/**
 * LLMLingua-2 checkpoints on the service host.
 *
 * A download runs there and takes minutes, so the only way to see it move is to
 * ask again. Polling keys off what the service reports, not off a flag set when
 * the button was clicked, so a page loaded in the middle of a download picks the
 * progress up where it is.
 */
function useLlmLinguaModel(active: boolean) {
  const [state, setState] = useState<LlmLinguaModelState | null>(null);
  const refresh = useCallback(() => { void getLlmLinguaModel().then(setState).catch(() => {}); }, []);

  useEffect(() => { if (active) refresh(); }, [active, refresh]);

  const downloading = state?.checkpoints.some(c => c.state === 'downloading') ?? false;
  useEffect(() => {
    if (!active || !downloading) return;
    const timer = setInterval(refresh, 3000);
    return () => clearInterval(timer);
  }, [active, downloading, refresh]);

  return { state, setState };
}

function mb(bytes: number): number {
  return Math.round(bytes / 1e6);
}

/** One checkpoint: what it costs, whether it is here, and how to get it. */
function CheckpointRow({ checkpoint, editable, onInstall }: {
  checkpoint: LlmLinguaCheckpointState;
  editable: boolean;
  onInstall: () => void;
}) {
  const { t } = useTranslation();
  const c = checkpoint;
  return (
    <div style={{ display: 'flex', alignItems: 'flex-start', gap: 10, padding: '6px 0' }}>
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: '0.75rem', fontWeight: 600 }}>
          {c.label}
          {c.isDefault && (
            <span style={{ fontSize: '0.62rem', fontWeight: 500, color: 'var(--text-muted)', marginLeft: 6 }}>{t('common.optimizerSteps.defaultBadge')}</span>
          )}
        </div>
        <div style={{ fontSize: '0.68rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.45 }}>
          {c.sizeMb > 0 ? `${c.sizeMb} MB. ` : ''}{c.note}
        </div>
        {c.state === 'downloading' && (
          <div style={{ marginTop: 6 }}>
            <div
              role="progressbar"
              aria-label={t('common.optimizerSteps.downloadingLabel', { label: c.label })}
              aria-valuenow={c.progress ?? 0}
              aria-valuemin={0}
              aria-valuemax={100}
              style={{ height: 4, borderRadius: 2, background: 'var(--border)', overflow: 'hidden' }}
            >
              {/* scaleX, not width: the bar redraws every poll and this one is
                  composited instead of reflowing the row. */}
              <div style={{
                width: '100%', height: '100%', background: 'var(--primary)',
                transform: `scaleX(${(c.progress ?? 0) / 100})`, transformOrigin: 'left',
                transition: 'transform 0.3s',
              }} />
            </div>
            <div style={{ fontSize: '0.66rem', color: 'var(--text-muted)', marginTop: 4 }}>
              {c.progress ?? 0}%
              {c.totalBytes ? ` (${t('common.optimizerSteps.progressOf', { loaded: mb(c.loadedBytes ?? 0), total: mb(c.totalBytes) })})` : ''}
            </div>
          </div>
        )}
        {c.error && (
          <div style={{ fontSize: '0.68rem', color: 'var(--danger)', marginTop: 4 }}>{c.error}</div>
        )}
      </div>
      {c.state === 'ready' ? (
        <span style={{ fontSize: '0.68rem', color: 'var(--success)', whiteSpace: 'nowrap', paddingTop: 2 }}>{t('common.optimizerSteps.downloaded')}</span>
      ) : c.state === 'absent' ? (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={!editable}
          onClick={onInstall}
          style={{ display: 'flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}
        >
          <Download size={13} /> {c.error ? t('common.optimizerSteps.retry') : t('common.optimizerSteps.download')}
        </button>
      ) : null}
    </div>
  );
}

/**
 * The checkpoint panel, rendered inside the llmlingua-2 row: the step is useless
 * without one, so the download lives next to the switch that needs it rather
 * than in a box of its own.
 */
function LlmLinguaPanel({ state, value, onPick, onState, editable }: {
  state: LlmLinguaModelState;
  value: string;
  onPick: (key: string) => void;
  onState: (next: LlmLinguaModelState) => void;
  editable: boolean;
}) {
  const { t } = useTranslation();
  const [err, setErr] = useState('');
  const ready = state.checkpoints.filter(c => c.state === 'ready');
  const picked = value === '' ? state.checkpoints.find(c => c.isDefault) : state.checkpoints.find(c => c.key === value);

  async function install(key: string) {
    setErr('');
    try {
      onState(await installLlmLinguaModel(key));
    } catch (e) {
      setErr(e instanceof Error ? e.message : t('common.optimizerSteps.startFailed'));
    }
  }

  if (!state.runtimeUsable) {
    // Same notice for both causes; the reason picks the sentence, the raw error is secondary detail.
    const reason = state.runtimeReason === 'load_failed' ? 'loadFailed' : 'notInstalled';
    return (
      <div className="notice-info" role="status" style={{ marginTop: 8, marginBottom: 0 }}>
        <div>{t(`common.optimizerSteps.runtime.${reason}`)}</div>
        {state.runtimeDetail && <code className="notice-detail" dir="ltr">{state.runtimeDetail}</code>}
      </div>
    );
  }

  return (
    <div
      style={{ marginTop: 10, borderTop: '1px solid var(--border)', paddingTop: 8 }}
      /* The row is draggable; a click meant for a control in here is not a drag. */
      onMouseDown={e => e.stopPropagation()}
    >
      <div style={{ fontSize: '0.68rem', color: 'var(--text-secondary)', marginBottom: 2 }}>
        {t('common.optimizerSteps.checkpointsNote')}
      </div>
      {state.checkpoints.map(c => (
        <CheckpointRow key={c.key} checkpoint={c} editable={editable} onInstall={() => void install(c.key)} />
      ))}
      {err && <div style={{ fontSize: '0.68rem', color: 'var(--danger)', marginTop: 4 }}>{err}</div>}
      {ready.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
          <span style={{ fontSize: '0.68rem', color: 'var(--text-secondary)' }}>{t('common.optimizerSteps.thisStepRunsOn')}</span>
          <SearchableSelect
            style={{ width: 260 }}
            ariaLabel={t('common.optimizerSteps.checkpointAria')}
            value={value}
            disabled={!editable}
            onChange={onPick}
            options={[
              { value: '', label: t('common.optimizerSteps.defaultCheckpoint') },
              ...ready.map(c => ({ value: c.key, label: c.label })),
            ]}
          />
        </div>
      )}
      {/* Picking the default while the default is not downloaded is the one way
          to end up with an enabled step that silently does nothing. */}
      {picked && picked.state !== 'ready' && (
        <div style={{ fontSize: '0.68rem', color: 'var(--warning)', marginTop: 6, lineHeight: 1.45 }}>
          {t('common.optimizerSteps.notDownloaded', { label: picked.label })}
        </div>
      )}
    </div>
  );
}

interface OptimizerStepsEditorProps {
  rows: OptimizerRow[];
  setRows: React.Dispatch<React.SetStateAction<OptimizerRow[]>>;
  /** Read-only rendering, used when the caller lacks manage permission. */
  disabled?: boolean;
}

/**
 * Ordered optimizer pipeline with per-step enable and threshold. Shared by the
 * router optimizer tab and the optimizer profile form, so both edit the exact
 * same pipeline.
 */
export function OptimizerStepsEditor({ rows, setRows, disabled = false }: OptimizerStepsEditorProps) {
  const { t } = useTranslation();
  const [draggedIdx, setDraggedIdx] = useState<number | null>(null);
  const editable = !disabled;
  const { state: llmLingua, setState: setLlmLingua } = useLlmLinguaModel(rows.some(r => r.id === 'llmlingua-2'));
  // Enabling llmlingua-2 with nothing downloaded produces a step that is skipped
  // on every request, so the switch waits for a checkpoint to exist.
  const llmLinguaReady = llmLingua?.checkpoints.some(c => c.state === 'ready') ?? false;

  function toggle(idx: number) {
    setRows(prev => prev.map((r, i) => i === idx ? { ...r, enabled: !r.enabled } : r));
  }

  function setModel(idx: number, key: string) {
    setRows(prev => prev.map((r, i) => {
      if (i !== idx) return r;
      if (key === '') { const { model: _model, ...rest } = r; return rest; }
      return { ...r, model: key };
    }));
  }

  function setThreshold(idx: number, value: string) {
    setRows(prev => prev.map((r, i) => {
      if (i !== idx) return r;
      if (value === '') { const { threshold: _threshold, ...rest } = r; return rest; }
      return { ...r, threshold: Number(value) };
    }));
  }

  // Native HTML5 drag reorder (same pattern as RoutingPoliciesEditor).
  function onDragStart(e: React.DragEvent, idx: number) {
    setDraggedIdx(idx);
    e.dataTransfer.effectAllowed = 'move';
    /* v8 ignore next 3 */
    setTimeout(() => {
      const el = document.getElementById(`optimizer-row-${idx}`);
      if (el) el.style.opacity = '0.4';
    }, 0);
  }
  function onDragEnter(e: React.DragEvent, targetIdx: number) {
    e.preventDefault();
    if (draggedIdx === null || draggedIdx === targetIdx) return;
    setRows(prev => {
      const copy = [...prev];
      const dragged = copy[draggedIdx]!;
      copy.splice(draggedIdx, 1);
      copy.splice(targetIdx, 0, dragged);
      return copy;
    });
    setDraggedIdx(targetIdx);
  }
  function onDragEnd(_e: React.DragEvent, idx: number) {
    setDraggedIdx(null);
    const el = document.getElementById(`optimizer-row-${idx}`);
    /* v8 ignore next */
    if (el) el.style.opacity = '1';
  }

  if (rows.length === 0) {
    return <EmptyState compact title={t('common.optimizerSteps.noneInstalled')} />;
  }

  return (
    <ReadOnlyContext.Provider value={!editable}>
    <fieldset className="form-lock" disabled={!editable} style={{ display: 'flex', flexDirection: 'column', gap: 10, ...(editable ? {} : { pointerEvents: 'none' }) }}>
      <div className="form-hint">{t('common.optimizerSteps.cacheHint')}</div>
      {rows.map((row, idx) => {
        const meta = OPTIMIZER_CATALOG[row.id];
        const spec = meta?.threshold;
        const needsCheckpoint = row.id === 'llmlingua-2';
        const toggleable = editable && (!needsCheckpoint || (llmLingua?.runtimeUsable && llmLinguaReady) || row.enabled);
        return (
        <div
          key={row.id}
          id={`optimizer-row-${idx}`}
          draggable={editable}
          onDragStart={(e) => onDragStart(e, idx)}
          onDragEnter={(e) => onDragEnter(e, idx)}
          onDragEnd={(e) => onDragEnd(e, idx)}
          /* v8 ignore next */
          onDragOver={(e) => e.preventDefault()}
          style={{
            display: 'flex', alignItems: 'flex-start', gap: 12,
            background: 'var(--surface-active)', padding: '12px',
            borderRadius: 8, border: '1px solid var(--border)',
            cursor: editable ? 'grab' : 'default', transition: 'opacity 0.2s',
          }}
        >
          <div style={{ color: 'var(--text-muted)', paddingTop: 2 }}><GripVertical size={16} /></div>
          <div style={{ flex: 1, minWidth: 0 }} data-testid={`optimizer-row-body-${row.id}`}>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap' }}>
              <Toggle
                checked={row.enabled}
                disabled={!toggleable}
                onChange={() => toggle(idx)}
                label={meta?.label ?? row.id}
              />
              {meta && <span className="badge badge-neutral">{t(`routers.compactor.class.${meta.klass}`)}</span>}
              {meta && <span className="badge badge-neutral">{t(`common.optimizerSteps.cacheSafety.${meta.cacheSafety}`)}</span>}
            </div>
            <div style={{ fontSize: '0.72rem', color: 'var(--text-muted)', marginTop: 2, lineHeight: 1.45 }}>
              {meta?.description}
            </div>
            {/* The reason a switch is locked stays on screen (never only in a tooltip). */}
            {editable && !toggleable && llmLingua?.runtimeUsable && (
              <div className="form-hint">{t('common.optimizerSteps.needsCheckpoint')}</div>
            )}
            {spec && (
              <AdvancedSettings testId={`optimizer-advanced-${row.id}`} forceOpen={row.threshold != null}>
              <div className="field-max">
                <FormField label={spec.label} hint={spec.help} suffix={spec.unit}>
                  <input
                    type="number"
                    min={spec.min}
                    max={spec.max}
                    step={spec.step}
                    className="form-input"
                    placeholder={spec.default != null ? String(spec.default) : ''}
                    disabled={!editable}
                    value={row.threshold ?? ''}
                    onChange={e => setThreshold(idx, e.target.value)}
                    onMouseDown={e => e.stopPropagation()}
                  />
                </FormField>
              </div>
              </AdvancedSettings>
            )}
            {needsCheckpoint && llmLingua && (
              <LlmLinguaPanel
                state={llmLingua}
                value={row.model ?? ''}
                onPick={key => setModel(idx, key)}
                onState={setLlmLingua}
                editable={editable}
              />
            )}
          </div>
        </div>
        );
      })}
    </fieldset>
    </ReadOnlyContext.Provider>
  );
}
