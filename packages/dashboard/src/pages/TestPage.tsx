import { useState, useRef, useEffect, useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  Send, Square, Paperclip, AlertCircle, AlertTriangle, Eye, EyeOff, CheckCircle2,
  ChevronLeft, ChevronRight, Code, Trash2, Save, BookOpen,
  SplitSquareHorizontal, MessageSquare, Split,
} from 'lucide-react';
import { AUTO_MODEL, blocksResponseStreaming } from '@routerly/shared';
import { getRouters, getExperiments, getPlaygroundPresets, createPlaygroundPreset, deletePlaygroundPreset, getTrace, streamTraces, getPlaygroundDebugLayout, setPlaygroundDebugLayout, type Router, type MaskedExperiment, type PlaygroundPreset, type TraceEntry } from '../api.js';
import { TraceLog } from '../components/TraceLog.js';
import { TraceSummary } from '../components/TraceSummary.js';
import { SearchableSelect } from '../components/SearchableSelect.js';
import { Checkbox } from '../components/Checkbox';
import { EmptyState } from '../components/EmptyState';
import { ResponseObjectView } from '../components/ResponseObjectView';
import { createChatReply, StreamCutError, type RawReply } from '../utils/chatReply';
import { Toggle } from '../components/Toggle';
import { CostValue } from '../components/CostValue';
import { isCaptureMode } from '../utils/captureMode.js';
import { uuid } from '../utils/uuid';
import { clampDebugWidth, maxDebugWidth, minDebugWidth, DEBUG_DEFAULT } from '../utils/debugPanelLayout.js';
import { useModelList } from '../hooks/useModelList.js';
import { routerModelOptions } from '../utils/models.js';
import { ModelListNotice } from '../components/BlockedModelNotice.js';
import type { SelectOption } from '../components/SearchableSelect.js';
import { reasoningField, splitThink } from '../utils/reasoning.js';

// Fixed placeholder shown instead of the real measured per-message latency while capturing
// documentation screenshots: the real value is wall-clock derived and differs between two
// runs of the same commit. See ../utils/captureMode.
const CAPTURE_MSG_LATENCY_MS = 380;

// ── Types ─────────────────────────────────────────────────────────────────────

interface GuardrailBlock {
  rule: string;
  target: string;
  action: string;
  blockMessage?: string;
}

interface Message {
  role: 'user' | 'assistant' | 'system';
  content: string | ContentPart[];
  thinking?: string;
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  /** Completion cost of the turn from its trace recap (ROUT-986): null when the price is not tracked, absent when there is no recap. */
  costUsd?: number | null | undefined;
  /** 'subscription' when the turn's recap says every call was included in a subscription; absent = pay per use. */
  billing?: 'subscription' | undefined;
  /** Guardrail judge token usage for this turn, summed from the trace (shown even when blocked). */
  guardrailInputTokens?: number;
  guardrailOutputTokens?: number;
  latencyMs?: number;
  /** The reply as received, for the raw view (ROUT-892); set when the turn ends. */
  raw?: RawReply;
  blocked?: GuardrailBlock;
  /** finish_reason from the final SSE chunk */
  finishReason?: string;
}

interface ContentPart {
  type: 'text' | 'image_url';
  text?: string;
  image_url?: { url: string };
}

type Mode = 'single' | 'compare';

// ── Helpers ───────────────────────────────────────────────────────────────────

/** ROUT-553: only standard chat fields go upstream; UI-only metadata (finishReason, tokens, latency, raw…) stays local. */
function wireMessage(m: Message): { role: Message['role']; content: Message['content'] } {
  return { role: m.role, content: m.content };
}

/** The conversation as sent upstream: a turn cut before any text has nothing to say. */
function wireHistory(messages: Message[]) {
  return messages.filter(m => !(m.raw?.interrupted && !m.content)).map(wireMessage);
}

/** Cost of one turn, read from the trace recap the trace card shows (ROUT-986): a number, null (price not tracked) or undefined (no recap, or usage not measured). */
function recapCost(entries: unknown[] | undefined): number | null | undefined {
  const recap = (entries as TraceEntry[] | undefined)?.find(e => e.message === 'trace:recap');
  if (!recap || recap.details.tokensUnknown === true) return undefined;
  const usd = recap.details.costUsd;
  return usd === null ? null : typeof usd === 'number' ? usd : undefined;
}

/** How many of the turns are on a subscription, and whether all of them are: what CostValue needs for a total. */
function subscriptionShare(turns: Array<{ billing?: 'subscription' | undefined }>) {
  const subscriptionCalls = turns.filter(m => m.billing === 'subscription').length;
  return { subscriptionCalls, subscriptionOnly: subscriptionCalls > 0 && subscriptionCalls === turns.length };
}

/** Subscription billing of one turn, read from the same recap as its cost. */
function recapBilling(entries: unknown[] | undefined): 'subscription' | undefined {
  const recap = (entries as TraceEntry[] | undefined)?.find(e => e.message === 'trace:recap');
  return recap?.details.billing === 'subscription' ? 'subscription' : undefined;
}

/** Total of several turns: null if one turn is not tracked, undefined if no turn has a cost. */
function sumCost(values: Array<number | null | undefined>): number | null | undefined {
  const known = values.filter((v): v is number | null => v !== undefined);
  if (known.length === 0) return undefined;
  if (known.includes(null)) return null;
  return (known as number[]).reduce((total, v) => total + v, 0);
}

/** A warning next to the figures of a turn. */
function TurnBadge({ label, testId }: { label: string; testId: string }) {
  return (
    <span
      data-testid={testId}
      style={{
        display: 'inline-flex', alignItems: 'center', gap: 3,
        background: 'color-mix(in srgb, var(--warning) 12%, transparent)',
        border: '1px solid color-mix(in srgb, var(--warning) 40%, transparent)',
        borderRadius: 4, padding: '1px 6px',
        color: 'var(--warning-text)', fontWeight: 600,
      }}
    >
      <AlertTriangle size={10} /> {label}
    </span>
  );
}

/** Switches one answer between the rendered text and the raw view. */
function RawToggle({ shown, onToggle }: { shown: boolean; onToggle: () => void }) {
  const { t } = useTranslation();
  return (
    <button type="button" onClick={onToggle}
      style={{ background: 'none', border: 'none', cursor: 'pointer', color: 'var(--text-muted)', display: 'flex', alignItems: 'center', gap: 3, padding: 0, fontSize: '0.7rem' }}
    >
      <Code size={11} /> {shown ? t('playground.rawToggle.rendered') : t('playground.rawToggle.raw')}
    </button>
  );
}

/** Shown in place of the text of a finished answer that has none. */
function NoText() {
  const { t } = useTranslation();
  return <span className="text-muted">{t('common.responseView.noText')}</span>;
}

function MdContent({ children }: { children: string }) {
  return (
    <div className="md-content">
      <ReactMarkdown remarkPlugins={[remarkGfm]}>{children}</ReactMarkdown>
    </div>
  );
}

// value === null means "not sent": the provider applies its own default. Moving the
// slider sets a value; unticking the checkbox (shown only when onClear is given) clears it.
function ParamSlider({ label, value, min, max, step, onChange, onClear }: {
  label: string; value: number | null; min: number; max: number; step: number;
  onChange: (v: number) => void; onClear?: () => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: '0.75rem', color: 'var(--text-muted)' }}>
      {onClear
        ? <Checkbox label={label} checked={value !== null} onChange={on => on ? onChange((min + max) / 2) : onClear()} />
        : <span>{label}</span>}
      <input type="range" aria-label={label} min={min} max={max} step={step} value={value ?? (min + max) / 2}
        onChange={e => onChange(parseFloat(e.target.value))}
        style={{ width: 80, accentColor: 'var(--primary)', opacity: value === null ? 0.4 : 1 }}
      />
      <span style={{ fontFamily: 'monospace', fontSize: '0.72rem', minWidth: 36 }}>{value ?? '—'}</span>
    </div>
  );
}

// ── Compare panel ─────────────────────────────────────────────────────────────

type PanelParams = { temperature: number | null; maxTokens: number; topP: number };
const DEFAULT_PARAMS: PanelParams = { temperature: null, maxTokens: 1024, topP: 1 };

function ComparePanel({
  apiKey, apiKeyB, systemPrompt, modelChoices,
  compareModelA, compareModelB, setCompareModelA, setCompareModelB,
}: {
  apiKey: string; apiKeyB: string; systemPrompt: string;
  /** Options for one panel, given its current value. */
  modelChoices: (current: string) => SelectOption[];
  compareModelA: string; compareModelB: string;
  setCompareModelA: (v: string) => void; setCompareModelB: (v: string) => void;
}) {
  const { t } = useTranslation();
  const [messagesA, setMessagesA] = useState<Message[]>([]);
  const [messagesB, setMessagesB] = useState<Message[]>([]);
  const [loadingA, setLoadingA] = useState(false);
  const [loadingB, setLoadingB] = useState(false);
  const [errorA, setErrorA] = useState<string | null>(null);
  const [errorB, setErrorB] = useState<string | null>(null);
  const [compareInput, setCompareInput] = useState('');
  const abortARef = useRef<AbortController | null>(null);
  const abortBRef = useRef<AbortController | null>(null);
  const [paramsA, setParamsA] = useState<PanelParams>(DEFAULT_PARAMS);
  const [paramsB, setParamsB] = useState<PanelParams>(DEFAULT_PARAMS);
  const [traceHistoryA, setTraceHistoryA] = useState<unknown[][]>([]);
  const [traceHistoryB, setTraceHistoryB] = useState<unknown[][]>([]);
  /** Answers switched to the raw view, as `A:2`. */
  const [showRaw, setShowRaw] = useState<Record<string, boolean>>({});

  async function sendToModel(
    modelId: string,
    content: string,
    prevMsgs: Message[],
    setMsgs: React.Dispatch<React.SetStateAction<Message[]>>,
    setLoading: (v: boolean) => void,
    setError: (v: string | null) => void,
    abortRef: React.MutableRefObject<AbortController | null>,
    key: string,
    params: PanelParams,
    setTraceHistory: React.Dispatch<React.SetStateAction<unknown[][]>>,
  ) {
    /* v8 ignore next */
    if (!key) return;
    setLoading(true);
    setError(null);
    const controller = new AbortController();
    abortRef.current = controller;
    const startMs = Date.now();
    let finalContent = '';
    let modelName = '';
    let assistantAdded = false;
    let inputTokens = 0;
    let outputTokens = 0;
    const turnTraces: unknown[] = [];
    // The trace never rides the LLM wire: the caller picks a correlation id, sends it
    // on the request and reads its own entries on the management side channel.
    const correlationId = uuid();
    let traceId = '';
    const stopTrace = await streamTraces({ correlationId }, ev => {
      traceId = ev.traceId;
      turnTraces.push(ev.entry);
    });

    const sysMsgs = systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : [];
    const payload = {
      model: modelId,
      messages: [...sysMsgs, ...wireHistory(prevMsgs.filter(m => m.role !== 'system')), { role: 'user' as const, content }],
      stream: true, stream_options: { include_usage: true },
      ...(params.temperature !== null && { temperature: params.temperature }), max_tokens: params.maxTokens, top_p: params.topP,
    };
    const reply = createChatReply(startMs);
    /** Writes the assistant turn, replacing the one already on screen. */
    const putTurn = (turn: Message) => {
      const replace = assistantAdded;
      assistantAdded = true;
      setMsgs(prev => replace ? [...prev.slice(0, -1), turn] : [...prev, turn]);
    };

    try {
      const cleanKey = key.trim().replace(/[''"""']/g, '');
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cleanKey}`, 'x-routerly-trace': correlationId, 'x-routerly-capture': 'live' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!res.ok || !res.body) {
        const body = await res.text();
        let msg = `HTTP ${res.status}`;
        try { const json = JSON.parse(body) as { error?: { message?: string } }; if (json.error?.message) msg = json.error.message; } catch {}
        throw new Error(msg);
      }
      await reply.read(res, data => {
        if (data.model && !modelName) modelName = data.model as string;
        if (data.usage) {
          inputTokens = data.usage.prompt_tokens ?? inputTokens;
          outputTokens = data.usage.completion_tokens ?? outputTokens;
        }
        const delta: string = data.choices?.[0]?.delta?.content || data.choices?.[0]?.message?.content || '';
        if (delta) {
          finalContent += delta;
          putTurn({ role: 'assistant', content: finalContent, model: modelName });
        }
      });
      const latencyMs = Date.now() - startMs;
      let traceEntries: unknown[] = turnTraces;
      if (traceId) {
        try { const td = await getTrace(traceId); traceEntries = td.trace; } catch {}
      }
      // The cost comes from the same entries the trace card reads, so it is written once they are known (ROUT-986).
      const costUsd = recapCost(traceEntries);
      const raw = reply.raw();
      putTurn({ role: 'assistant', content: finalContent, model: modelName, inputTokens, outputTokens, latencyMs, costUsd, billing: recapBilling(traceEntries), ...(raw ? { raw } : {}) });
      setTraceHistory(prev => [...prev, traceEntries]);
    } catch (e) {
      const stopped = e instanceof Error && e.name === 'AbortError';
      const raw = reply.raw();
      // A reply cut by a stop or a failure keeps what already arrived.
      if (raw?.response) putTurn({ role: 'assistant', content: finalContent, model: modelName, latencyMs: Date.now() - startMs, raw: { ...raw, interrupted: true } });
      else if (!stopped) setMsgs(prev => prev.slice(0, -1));
      if (e instanceof Error && !stopped) setError(e instanceof StreamCutError ? t('common.responseView.connectionCut') : e.message);
    } finally {
      stopTrace();
      abortRef.current = null;
      setLoading(false);
    }
  }

  function handleSend() {
    if (!compareInput.trim() || !apiKey) return;
    const content = compareInput.trim();
    setCompareInput('');
    const userMsg: Message = { role: 'user', content };
    setMessagesA(prev => [...prev, userMsg]);
    setMessagesB(prev => [...prev, userMsg]);
    const keyB = apiKeyB.trim() || apiKey; // ponytail: fall back to apiKey if apiKeyB empty
    sendToModel(compareModelA, content, messagesA, setMessagesA, setLoadingA, setErrorA, abortARef, apiKey, paramsA, setTraceHistoryA);
    sendToModel(compareModelB, content, messagesB, setMessagesB, setLoadingB, setErrorB, abortBRef, keyB, paramsB, setTraceHistoryB);
  }

  const cols = [
    { label: 'A', model: compareModelA, setModel: setCompareModelA, msgs: messagesA, loading: loadingA, error: errorA, abortRef: abortARef, params: paramsA, setParams: setParamsA, traceHistory: traceHistoryA },
    { label: 'B', model: compareModelB, setModel: setCompareModelB, msgs: messagesB, loading: loadingB, error: errorB, abortRef: abortBRef, params: paramsB, setParams: setParamsB, traceHistory: traceHistoryB },
  ];

  return (
    <div style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
      <div style={{ display: 'flex', gap: 12, minHeight: 0, flex: 1 }}>
        {cols.map(({ label, model, setModel, msgs, loading: colLoading, error: colError, abortRef, params, setParams, traceHistory }) => {
          const display = msgs.filter(m => m.role !== 'system');
          const assistantMsgs = display.filter(m => m.role === 'assistant');
          /* v8 ignore next 2 */
          const totalIn = assistantMsgs.reduce((s, m) => s + (m.inputTokens ?? 0), 0);
          /* v8 ignore next */
          const totalOut = assistantMsgs.reduce((s, m) => s + (m.outputTokens ?? 0), 0);
          return (
            <div key={label} className="card" style={{ flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
              <div style={{ padding: '8px 14px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                  <span style={{ fontSize: '0.78rem', fontWeight: 600, color: 'var(--text-secondary)' }}>{t('playground.compare.modelLabel', { label })}</span>
                  <SearchableSelect
                    options={[{ value: '', label: t('playground.compare.modelSelectPlaceholder') }, ...modelChoices(model)]}
                    value={model}
                    onChange={setModel}
                    placeholder={t('playground.compare.modelSelectPlaceholder')}
                    ariaLabel={t('playground.compare.modelLabel', { label })}
                    style={{ flex: 1, fontSize: '0.78rem' }}
                  />
                </div>
                <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                  <ParamSlider label={t('playground.params.temp')} value={params.temperature} min={0} max={2} step={0.1} onChange={v => setParams((p: PanelParams) => ({ ...p, temperature: v }))} onClear={() => setParams((p: PanelParams) => ({ ...p, temperature: null }))} />
                  <ParamSlider label={t('playground.params.maxTokens')} value={params.maxTokens} min={64} max={8192} step={64} onChange={v => setParams((p: PanelParams) => ({ ...p, maxTokens: v }))} />
                  <ParamSlider label={t('playground.params.topP')} value={params.topP} min={0} max={1} step={0.05} onChange={v => setParams((p: PanelParams) => ({ ...p, topP: v }))} />
                </div>
                {assistantMsgs.length > 0 && (
                  <div style={{ display: 'flex', gap: 8, alignItems: 'center', paddingTop: 4, borderTop: '1px solid var(--border)', fontSize: '0.68rem', color: 'var(--text-muted)', fontFamily: 'monospace' }}>
                    <span>temp: {params.temperature ?? '—'}</span>
                    <span>↑{totalIn} ↓{totalOut} tok</span>
                    <span><CostValue usd={sumCost(assistantMsgs.map(m => m.costUsd))} {...subscriptionShare(assistantMsgs)} /></span>
                  </div>
                )}
              </div>
              <div style={{ flex: 1, overflowY: 'auto', padding: 14, display: 'flex', flexDirection: 'column', gap: 10 }}>
                {display.length === 0 ? (
                  <p style={{ margin: 'auto', fontSize: '0.82rem', color: 'var(--text-muted)', textAlign: 'center' }}>{t('playground.compare.noMessages')}</p>
                ) : (
                  display.map((msg, i) => {
                    const isAssistant = msg.role === 'assistant';
                    const rawKey = `${label}:${i}`;
                    const raw = isAssistant && showRaw[rawKey] ? msg.raw : undefined;
                    return (
                      <div key={i} style={{ alignSelf: isAssistant ? 'flex-start' : 'flex-end', maxWidth: '90%', ...(raw ? { width: '90%' } : {}), minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: isAssistant ? 'flex-start' : 'flex-end' }}>
                        <div style={{
                          background: isAssistant ? 'var(--bg-elevated)' : 'var(--primary)',
                          color: isAssistant ? 'var(--text-primary)' : 'var(--on-accent)',
                          padding: '8px 12px',
                          borderRadius: isAssistant ? '14px 14px 14px 4px' : '14px 14px 4px 14px',
                          border: isAssistant ? '1px solid var(--border)' : 'none',
                          fontSize: '0.88rem', lineHeight: 1.5,
                          ...(raw ? { width: '100%' } : {}), minWidth: 0, maxWidth: '100%',
                        }}>
                        {!isAssistant ? <span style={{ whiteSpace: 'pre-wrap' }}>{msg.content as string}</span>
                            : raw ? <ResponseObjectView {...raw} />
                            : msg.raw && !msg.content ? <NoText />
                            : <MdContent>{msg.content as string}</MdContent>
                          }
                        </div>
                        {isAssistant && (
                          <div style={{ display: 'flex', gap: 6, marginTop: 3, fontSize: '0.68rem', color: 'var(--text-muted)', flexWrap: 'wrap', alignItems: 'center' }}>
                            {msg.latencyMs ? <span>{isCaptureMode() ? CAPTURE_MSG_LATENCY_MS : msg.latencyMs}ms</span> : null}
                            {(msg.inputTokens || msg.outputTokens) ? (
                              /* v8 ignore next 3 */
                              <span style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, padding: '1px 4px', fontFamily: 'monospace' }}>
                                ↑{msg.inputTokens ?? 0} ↓{msg.outputTokens ?? 0} tok{msg.costUsd !== undefined && <> | <CostValue usd={msg.costUsd} billing={msg.billing} /></>}
                              </span>
                            ) : null}
                            {msg.raw?.interrupted && <TurnBadge testId="interrupted-badge" label={t('common.responseView.interruptedBadge')} />}
                            {msg.raw && <RawToggle shown={!!raw} onToggle={() => setShowRaw(prev => ({ ...prev, [rawKey]: !prev[rawKey] }))} />}
                            {/* v8 ignore start */
                            (msg.guardrailInputTokens || msg.guardrailOutputTokens) ? (
                              <span title={t('playground.compare.guardrailTokensTitle')} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, padding: '1px 4px', fontFamily: 'monospace' }}>
                                guardrail ↑{msg.guardrailInputTokens ?? 0} ↓{msg.guardrailOutputTokens ?? 0} tok
                              </span>
                            ) : null /* v8 ignore stop */}
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
                {colLoading && (
                  <div style={{ alignSelf: 'flex-start', padding: '8px 12px', background: 'var(--bg-elevated)', borderRadius: '14px 14px 14px 4px', border: '1px solid var(--border)' }}>
                    <span className="spinner" style={{ width: 13, height: 13, borderWidth: 2 }} />
                  </div>
                )}
                {colError && (
                  <div style={{ fontSize: '0.78rem', color: 'var(--danger)', display: 'flex', alignItems: 'center', gap: 4, minWidth: 0, overflowWrap: 'anywhere' }}>
                    <AlertCircle size={12} style={{ flexShrink: 0 }} /> {colError}
                  </div>
                )}
              </div>
              {traceHistory.length > 0 && (
                <details style={{ borderTop: '1px solid var(--border)' }}>
                  <summary style={{ cursor: 'pointer', padding: '6px 14px', fontSize: '0.75rem', color: 'var(--text-muted)', background: 'var(--bg-surface)', userSelect: 'none', display: 'list-item' }}>
                    {t('playground.compare.debugTurns', { count: traceHistory.length })}
                  </summary>
                  <div style={{ maxHeight: 200, overflowY: 'auto', padding: 10, background: 'var(--bg-base)', fontSize: '0.82rem' }}>
                    {[...traceHistory.entries()].reverse().map(([i, traces]) => (
                      <div key={i} style={{ marginBottom: 8 }}>
                        <TraceSummary
                          trace={traces as TraceEntry[]}
                          turn={i + 1}
                          collapsible
                          defaultOpen={i === traceHistory.length - 1}
                        >
                          <details>
                            <summary style={{ cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-muted)', padding: '4px 8px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, userSelect: 'none', display: 'list-item' }}>{t('playground.debug.turnTraceLog', { turn: i + 1 })}</summary>
                            <div style={{ marginTop: 4, padding: 8, background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4 }}>
                              <TraceLog entries={traces as TraceEntry[]} collapsed />
                            </div>
                          </details>
                        </TraceSummary>
                      </div>
                    ))}
                  </div>
                </details>
              )}
              {colLoading && (
                <div style={{ padding: '6px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'center' }}>
                  <button className="btn btn-danger" style={{ fontSize: '0.75rem', padding: '3px 8px', display: 'flex', gap: 4, alignItems: 'center' }} onClick={() => abortRef.current?.abort()}>
                    <Square size={11} /> {t('playground.compare.stop')}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
      <div style={{ marginTop: 10, display: 'flex', gap: 8, alignItems: 'flex-end', flexShrink: 0 }}>
        <textarea
          className="form-input"
          rows={2}
          placeholder={t('playground.compare.inputPlaceholder')}
          aria-label={t('playground.messageLabel')}
          style={{ flex: 1, resize: 'none', fontFamily: 'inherit' }}
          value={compareInput}
          onChange={e => setCompareInput(e.target.value)}
          onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
        />
        <button className="btn btn-primary" aria-label={t('playground.send')} onClick={handleSend} disabled={!compareInput.trim() || !apiKey || loadingA || loadingB}>
          <Send size={15} />
        </button>
      </div>
    </div>
  );
}

// ── Main page ─────────────────────────────────────────────────────────────────

export function TestPage() {
  const { t } = useTranslation();
  const [routers, setRouters] = useState<Router[]>([]);
  const [experiments, setExperiments] = useState<MaskedExperiment[]>([]);
  const [apiKey, setApiKey] = useState('');
  const [showKey, setShowKey] = useState(false);
  const [mode, setMode] = useState<Mode>('single');

  // Single mode
  const [systemPromptOpen, setSystemPromptOpen] = useState(false);
  const [systemPrompt, setSystemPrompt] = useState('You are a helpful AI assistant.');
  const [selectedModelId, setSelectedModelId] = useState('');
  const [temperature, setTemperature] = useState<number | null>(null);
  const [maxTokens, setMaxTokens] = useState(1024);
  const [topP, setTopP] = useState(1);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const [attachedImage, setAttachedImage] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [showRaw, setShowRaw] = useState<Record<number, boolean>>({});
  const abortRef = useRef<AbortController | null>(null);
  const endRef = useRef<HTMLDivElement>(null);
  const debugTopRef = useRef<HTMLDivElement>(null);
  const [debugTraceHistory, setDebugTraceHistory] = useState<(unknown[] | null)[]>([]);
  const [showDebugSidebar, setShowDebugSidebar] = useState(() => !getPlaygroundDebugLayout().collapsed);
  const [debugWidth, setDebugWidth] = useState(() => getPlaygroundDebugLayout().width ?? DEBUG_DEFAULT);
  const [bodyWidth, setBodyWidth] = useState(1600);
  const bodyRef = useRef<HTMLDivElement>(null);
  // The stored width is kept as chosen; the width in use is always re-limited to the current window.
  const effectiveDebugWidth = clampDebugWidth(debugWidth, bodyWidth);
  useEffect(() => { setPlaygroundDebugLayout({ width: debugWidth, collapsed: !showDebugSidebar }); }, [debugWidth, showDebugSidebar]);
  useEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    // clientWidth includes the 32px side padding of the row
    const measure = () => setBodyWidth(el.clientWidth ? el.clientWidth - 64 : 1600);
    measure();
    if (typeof ResizeObserver === 'undefined') { window.addEventListener('resize', measure); return () => window.removeEventListener('resize', measure); }
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const setDebugWidthClamped = (w: number) => setDebugWidth(clampDebugWidth(w, bodyWidth));
  const startDebugResize = (e: React.PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const startX = e.clientX, startW = effectiveDebugWidth;
    const target = e.currentTarget;
    target.setPointerCapture?.(e.pointerId);
    const move = (ev: PointerEvent) => setDebugWidthClamped(startW + (startX - ev.clientX));
    const up = () => { target.removeEventListener('pointermove', move); target.removeEventListener('pointerup', up); target.removeEventListener('pointercancel', up); };
    target.addEventListener('pointermove', move);
    target.addEventListener('pointerup', up);
    target.addEventListener('pointercancel', up);
  };
  const onDebugResizeKey = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const step = e.shiftKey ? 64 : 16;
    if (e.key === 'ArrowLeft') setDebugWidthClamped(effectiveDebugWidth + step);
    else if (e.key === 'ArrowRight') setDebugWidthClamped(effectiveDebugWidth - step);
    else if (e.key === 'Home') setDebugWidthClamped(minDebugWidth(bodyWidth));
    else if (e.key === 'End') setDebugWidthClamped(maxDebugWidth(bodyWidth));
    else if (e.key === 'Enter') setDebugWidthClamped(DEBUG_DEFAULT);
    else return;
    e.preventDefault();
  };

  // Stream toggle (disabled when streamingDisabled)
  const [streamEnabled, setStreamEnabled] = useState(true);

  // Compare mode
  const [compareModelA, setCompareModelA] = useState('');
  const [compareModelB, setCompareModelB] = useState('');
  const [apiKeyB, setApiKeyB] = useState('');
  const [showKeyB, setShowKeyB] = useState(false);

  // Presets
  const [showPresetsPanel, setShowPresetsPanel] = useState(false);
  const [presets, setPresets] = useState<PlaygroundPreset[]>([]);
  const [presetsLoading, setPresetsLoading] = useState(false);
  const [savePresetName, setSavePresetName] = useState('');
  const [showSaveForm, setShowSaveForm] = useState(false);

  // A token is a router's or an experiment's (ROUT-1020): the experiment carries its own tokens, routed through its variants.
  // The router is known only from the token the user pastes: nothing is preselected from the URL.
  const { matchedRouter, matchedToken, matchedExperiment } = useMemo(() => {
    if (!apiKey || apiKey.length < 10) return { matchedRouter: null, matchedToken: null, matchedExperiment: null };
    const snippet = apiKey.trim().substring(0, 10);
    for (const p of routers) {
      const t = p.tokens?.find(tk => tk.tokenSnippet === snippet);
      if (t) return { matchedRouter: p, matchedToken: t, matchedExperiment: null };
    }
    for (const e of experiments) {
      const t = e.tokens?.find(tk => tk.tokenSnippet === snippet);
      if (t) return { matchedRouter: null, matchedToken: t, matchedExperiment: e };
    }
    return { matchedRouter: null, matchedToken: null, matchedExperiment: null };
  }, [apiKey, routers, experiments]);
  const matched = matchedRouter ?? matchedExperiment;
  const matchedIcon = matchedExperiment ? <Split size={12} /> : <CheckCircle2 size={12} />;
  const canSend = !!apiKey;

  // The routers an experiment routes to, in variant order; the targets are the models they offer.
  const experimentRouters = useMemo(
    () => (matchedExperiment?.variants ?? []).map(v => routers.find(r => r.id === v.routerId)).filter((r): r is Router => !!r),
    [matchedExperiment, routers],
  );
  const targetIds = useMemo(() => matchedExperiment
    ? [...new Set(experimentRouters.flatMap(r => r.models?.map(m => m.modelId) ?? []))]
    : matchedRouter?.models?.map(m => m.modelId) ?? [],
  [matchedRouter, matchedExperiment, experimentRouters]);
  const { models, state: modelsState } = useModelList();
  // The chat targets of the router, blocked ones included (visible with the reason, not selectable): without the list, its targets as they are.
  const modelChoices = (current: string) => routerModelOptions(models, targetIds, 'chat', [current]);
  // The default is the first target that is really selectable: a blocked first target is not a default.
  const defaultTarget = routerModelOptions(models, targetIds, 'chat').find(o => !o.blocked)?.value;
  // Nothing to send to: the request is known to fail, so it is not made.
  const noTarget = !!models && targetIds.length > 0 && !selectedModelId && !defaultTarget;

  // ponytail: response-blocking rule => whole response must be buffered => no streaming
  const streamingDisabled = useMemo(
    () => blocksResponseStreaming(matchedRouter?.guardrails?.rules),
    [matchedRouter],
  );

  useEffect(() => { getRouters().then(setRouters).catch(console.error); }, []);
  // Without the experiments the page still works for routers: the experiment tokens are then unknown.
  useEffect(() => { getExperiments().then(setExperiments).catch(() => setExperiments([])); }, []);

  useEffect(() => {
    if (!matchedRouter) { setPresets([]); return; }
    setPresetsLoading(true);
    getPlaygroundPresets(matchedRouter.id)
      .then(setPresets)
      .catch(() => setPresets([]))
      .finally(() => setPresetsLoading(false));
  }, [matchedRouter?.id]);

  useEffect(() => { endRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [messages, loading]);
  // The newest turn is at the top of the list, so that is where the debug panel goes.
  useEffect(() => { debugTopRef.current?.scrollIntoView({ behavior: 'smooth' }); }, [debugTraceHistory]);

  // ── Send ───────────────────────────────────────────────────────────────────

  async function handleSend() {
    if ((!input.trim() && !attachedImage) || !canSend || noTarget || loading) return;

    let userContent: string | ContentPart[] = input.trim();
    if (attachedImage) {
      userContent = [
        { type: 'text', text: input.trim() },
        { type: 'image_url', image_url: { url: attachedImage } },
      ];
    }

    const newMessages = [...messages, { role: 'user' as const, content: userContent }];
    setMessages(newMessages);
    setInput('');
    setAttachedImage(null);
    setLoading(true);
    setError(null);

    const controller = new AbortController();
    abortRef.current = controller;
    const turnIndex = debugTraceHistory.length;
    setDebugTraceHistory(prev => [...prev, []]);

    // The trace never rides the LLM wire: the caller picks a correlation id, sends it
    // on the request and reads its own entries on the management side channel.
    const correlationId = uuid();
    let traceId = '';
    const stopTrace = await streamTraces({ correlationId }, ev => {
      traceId = ev.traceId;
      setDebugTraceHistory(prev => {
        const u = [...prev];
        /* v8 ignore next */
        const cur = (u[turnIndex] as unknown[]) ?? [];
        u[turnIndex] = [...cur, ev.entry];
        return u;
      });
    });

    const sysMsgs = systemPrompt ? [{ role: 'system' as const, content: systemPrompt }] : [];
    // «Auto» on a plain router asks for no model in particular: naming a target would cap the price at it (ROUT-1067).
    // An experiment is the same: its variant routers choose, so AUTO goes out when all of them are plain routers.
    const plainRouter = (r: Router) => (r.kind ?? 'router') === 'router';
    const routerChooses = matchedExperiment
      ? experimentRouters.length > 0 && experimentRouters.every(plainRouter) && targetIds.length > 0
      : !!matchedRouter && plainRouter(matchedRouter) && targetIds.length > 0;
    const modelToUse = selectedModelId || (routerChooses ? AUTO_MODEL : models ? defaultTarget : matchedRouter?.routingModelId || targetIds[0]) || '';

    // ponytail: streamingDisabled forces stream=false; otherwise respect user toggle
    const stream = streamingDisabled ? false : streamEnabled;
    const payload = {
      model: modelToUse,
      messages: [...sysMsgs, ...wireHistory(newMessages)],
      stream,
      // The token usage of a stream is only reported when asked for.
      ...(stream ? { stream_options: { include_usage: true } } : {}),
      ...(temperature !== null && { temperature }), max_tokens: maxTokens, top_p: topP,
    };

    let finalContent = '';
    let thinkingAccum = '';
    let modelName = '';
    let assistantAdded = false;
    let inputTokens = 0;
    let outputTokens = 0;
    let finishReason = '';
    let stopReason = '';
    const startMs = Date.now();
    const reply = createChatReply(startMs);
    /** Writes the assistant turn, replacing the one already on screen. */
    const putTurn = (turn: Message) => {
      const replace = assistantAdded;
      assistantAdded = true;
      setMessages(prev => replace ? [...prev.slice(0, -1), turn] : [...prev, turn]);
    };
    // finalContent keeps the text as it arrived; the view shows a leading <think> block apart (ROUT-1336).
    const view = () => { const sp = splitThink(finalContent); const thinking = thinkingAccum + sp.thinking; return { content: sp.content, ...(thinking ? { thinking } : {}) }; };
    const putPartial = () => putTurn({ role: 'assistant', model: modelName, ...view() });

    try {
      const cleanKey = apiKey.trim().replace(/[''"""']/g, '');
      const res = await fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cleanKey}`, 'x-routerly-trace': correlationId, 'x-routerly-capture': 'live' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });

      if (!res.ok || !res.body) {
        const body = await res.text();
        let msg = `HTTP ${res.status}`;
        try { const json = JSON.parse(body) as { error?: { message?: string } }; if (json.error?.message) msg = json.error.message; } catch {}
        throw new Error(msg);
      }
      await reply.read(res, data => {
        if (data.model && !modelName) modelName = data.model as string;
        if (data.usage) {
          inputTokens = data.usage.prompt_tokens ?? inputTokens;
          outputTokens = data.usage.completion_tokens ?? outputTokens;
        }

        // Track finish/stop reason for block detection
        const fr: string | undefined = data.choices?.[0]?.finish_reason;
        if (fr) finishReason = fr;
        const sr: string | undefined = data.stop_reason;
        if (sr) stopReason = sr;

        const part = data.choices?.[0]?.delta ?? data.choices?.[0]?.message;
        const thinking: string = reasoningField(part);
        const delta: string = part?.content || '';
        thinkingAccum += thinking;
        finalContent += delta;
        if (thinking || delta) putPartial();
      });

      const latencyMs = Date.now() - startMs;
      const isBlocked = finishReason === 'content_filter' || stopReason === 'refusal';

      // Fetch full trace from API (live entries may be incomplete; the stored trace is authoritative)
      let traceEntries: TraceEntry[] = [];
      if (traceId) {
        try {
          const traceData = await getTrace(traceId);
          traceEntries = traceData.trace;
          // Merge trace entries into debug sidebar (replace SSE-collected entries with full trace)
          setDebugTraceHistory(prev => {
            const u = [...prev];
            u[turnIndex] = traceEntries;
            return u;
          });
        } catch {
          // Trace fetch failed — keep the entries collected live
        }
      }

      // Extract guardrail block info from trace
      let blocked: GuardrailBlock | undefined;
      if (isBlocked) {
        /* v8 ignore next */
        // The entry that blocked; an earlier one that did not (a skipped candidate) explains nothing (RLY-739).
        const guardEntries = traceEntries.filter(e => e.message === 'guardrail:triggered' || e.message === 'guardrail:response-triggered');
        const guardEntry = guardEntries.find(e => e.details?.block === true) ?? guardEntries[0];
        if (guardEntry?.details) {
          const bk = guardEntry.details.block;
          const lg = guardEntry.details.log;
          /* v8 ignore next */
          const action = [bk && 'block', lg && 'log'].filter(Boolean).join('+') || 'block';
          /* v8 ignore next */
          const bm = guardEntry.details.blockMessage ? String(guardEntry.details.blockMessage) : undefined;
          /* v8 ignore next 6 */
          blocked = {
            rule: String(guardEntry.details.rule ?? '—'),
            target: String(guardEntry.details.target ?? '—'),
            action,
            ...(bm ? { blockMessage: bm } : {}),
          };
        } else {
          // No trace entry found — still mark as blocked with minimal info
          blocked = { rule: '—', target: '—', action: 'block' };
        }
      }

      // Sum guardrail judge token usage across evaluated rules (request + response), so the
      // Playground surfaces guardrail cost per turn — including a blocked turn, which has no completion.
      let guardrailIn = 0, guardrailOut = 0;
      for (const e of traceEntries) {
        if (e.message !== 'guardrail:evaluated') continue;
        const rules = (e.details as { rules?: Array<{ usage?: { inputTokens?: number; outputTokens?: number } }> }).rules;
        if (!Array.isArray(rules)) continue;
        for (const r of rules) { guardrailIn += r.usage?.inputTokens ?? 0; guardrailOut += r.usage?.outputTokens ?? 0; }
      }

      const raw = reply.raw();
      putTurn({
        role: 'assistant', model: modelName, ...view(),
        inputTokens, outputTokens, latencyMs, costUsd: recapCost(traceEntries), billing: recapBilling(traceEntries),
        ...(raw ? { raw } : {}),
        ...(blocked ? { blocked } : {}),
        ...(finishReason ? { finishReason } : {}),
        ...(guardrailIn || guardrailOut ? { guardrailInputTokens: guardrailIn, guardrailOutputTokens: guardrailOut } : {}),
      });
    } catch (e) {
      const stopped = e instanceof Error && e.name === 'AbortError';
      const raw = reply.raw();
      // A reply cut by a stop or a failure keeps what already arrived.
      if (raw?.response) {
        putTurn({
          role: 'assistant', model: modelName, ...view(), latencyMs: Date.now() - startMs,
          raw: { ...raw, interrupted: true },
        });
      } else if (!stopped) setMessages(prev => prev.slice(0, -1));
      if (e instanceof Error && !stopped) setError(e instanceof StreamCutError ? t('common.responseView.connectionCut') : e.message);
    } finally {
      stopTrace();
      abortRef.current = null;
      setLoading(false);
    }
  }

  function handleStop() { abortRef.current?.abort(); }

  function handleFileAttach(e: React.ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    /* v8 ignore next */
    if (!file) return;
    if (!file.type.startsWith('image/')) { setError(t('playground.errors.onlyImages')); return; }
    const reader = new FileReader();
    reader.onload = ev => setAttachedImage(ev.target?.result as string);
    reader.readAsDataURL(file);
    /* v8 ignore next */
    if (fileInputRef.current) fileInputRef.current.value = '';
  }

  // ── Presets ────────────────────────────────────────────────────────────────

  function loadPreset(preset: PlaygroundPreset) {
    setShowRaw({});
    setSystemPrompt(preset.systemPrompt);
    setSystemPromptOpen(true);
    if (preset.messages) {
      setMessages(preset.messages.map(m => ({ role: m.role, content: m.content })));
    } else {
      setMessages([]);
    }
    setShowPresetsPanel(false);
  }

  async function savePreset() {
    /* v8 ignore next */
    if (!matchedRouter || !savePresetName.trim()) return;
    const convoMsgs = messages
      .filter(m => m.role !== 'system' && typeof m.content === 'string')
      .map(m => ({ role: m.role as 'user' | 'assistant', content: m.content as string }));
    try {
      const presetData: { name: string; systemPrompt: string; messages?: Array<{ role: 'user' | 'assistant'; content: string }> } = {
        name: savePresetName.trim(),
        systemPrompt,
      };
      if (convoMsgs.length > 0) presetData.messages = convoMsgs;
      const created = await createPlaygroundPreset(matchedRouter.id, presetData);
      setPresets(prev => [...prev, created]);
      setSavePresetName('');
      setShowSaveForm(false);
    } catch (e) { console.error('Failed to save preset', e); }
  }

  async function deletePreset(presetId: string) {
    /* v8 ignore next */
    if (!matchedRouter) return;
    try {
      await deletePlaygroundPreset(matchedRouter.id, presetId);
      setPresets(prev => prev.filter(p => p.id !== presetId));
    } catch (e) { console.error('Failed to delete preset', e); }
  }

  // ── Render ─────────────────────────────────────────────────────────────────

  const displayMessages = messages.filter(m => m.role !== 'system');

  return (
    <div style={{ display: 'flex', flexDirection: 'column', height: 'calc(100vh - 48px)', animation: 'fade-in 0.2s ease' }}>

      {/* Header */}
      <div className="page-header" style={{ paddingBottom: 16, flexShrink: 0 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', flexWrap: 'wrap', gap: 12 }}>
          <div>
            <h1 style={{ margin: 0 }}>{t('playground.title')}</h1>
            <p style={{ margin: '4px 0 0', fontSize: '0.85rem', color: 'var(--text-secondary)' }}>
              {t('playground.subtitle')}
            </p>
          </div>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
            {/* Mode toggle */}
            <div className="segmented" role="group" aria-label={t('playground.mode.label')}>
              {(['single', 'compare'] as Mode[]).map(m => (
                <button key={m} type="button" className={`segmented-item${mode === m ? ' is-active' : ''}`} aria-pressed={mode === m}
                  onClick={() => setMode(m)} style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}>
                  {m === 'single' ? <MessageSquare size={13} /> : <SplitSquareHorizontal size={13} />}
                  {t(`playground.mode.${m}`)}
                </button>
              ))}
            </div>

            {/* Token input(s) */}
            {mode === 'compare' ? (
              <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
                {([
                  { id: 'playground-token-a', label: t('playground.token.labelA'), placeholder: t('playground.token.placeholder'), value: apiKey, set: setApiKey, show: showKey, setShow: setShowKey },
                  { id: 'playground-token-b', label: t('playground.token.labelB'), placeholder: t('playground.token.placeholderB'), value: apiKeyB, set: setApiKeyB, show: showKeyB, setShow: setShowKeyB },
                ]).map(({ id, label, placeholder, value, set, show, setShow }) => (
                  <div key={label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <label htmlFor={id} style={{ fontSize: '0.78rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{label}:</label>
                    <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                      <input
                        id={id}
                        type={show ? 'text' : 'password'}
                        className="form-input"
                        style={{ width: 180, padding: '5px 32px 5px 10px', fontSize: '0.82rem', fontFamily: 'monospace' }}
                        placeholder={placeholder}
                        value={value}
                        onChange={e => set(e.target.value)}
                        autoComplete="new-password"
                      />
                      <button type="button" onClick={() => setShow(!show)} aria-label={t(show ? 'playground.hideKey' : 'playground.showKey')}
                        style={{ position: 'absolute', right: 6, background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: 2 }}>
                        {show ? <EyeOff size={13} /> : <Eye size={13} />}
                      </button>
                    </div>
                  </div>
                ))}
                {(apiKey.length >= 10 || matched) && (
                  matched ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.75rem', color: 'var(--success)' }}>
                      {matchedIcon} {matched.name}
                    </span>
                  ) : (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.75rem', color: 'var(--warning)' }}>
                      <AlertCircle size={12} /> {t('playground.token.unknownToken')}
                    </span>
                  )
                )}
              </div>
            ) : (
              <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                <label htmlFor="playground-token" style={{ fontSize: '0.78rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{t('playground.token.label')}</label>
                <div style={{ position: 'relative', display: 'flex', alignItems: 'center' }}>
                  <input
                    id="playground-token"
                    type={showKey ? 'text' : 'password'}
                    className="form-input"
                    style={{ width: 220, padding: '5px 32px 5px 10px', fontSize: '0.82rem', fontFamily: 'monospace' }}
                    placeholder={t('playground.token.placeholder')}
                    value={apiKey}
                    onChange={e => setApiKey(e.target.value)}
                    autoComplete="new-password"
                  />
                  <button type="button" onClick={() => setShowKey(!showKey)} aria-label={t(showKey ? 'playground.hideKey' : 'playground.showKey')}
                    style={{ position: 'absolute', right: 6, background: 'none', border: 'none', color: 'var(--text-muted)', cursor: 'pointer', padding: 2 }}>
                    {showKey ? <EyeOff size={13} /> : <Eye size={13} />}
                  </button>
                </div>
                {(apiKey.length >= 10 || matched) && (
                  matched ? (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.75rem', color: 'var(--success)' }}>
                      {matchedIcon}
                      {matched.name}
                      {matchedToken?.labels?.length ? <span style={{ color: 'var(--text-muted)', fontSize: '0.7rem' }}>({matchedToken.labels.join(', ')})</span> : null}
                    </span>
                  ) : (
                    <span style={{ display: 'flex', alignItems: 'center', gap: 4, fontSize: '0.75rem', color: 'var(--warning)' }}>
                      <AlertCircle size={12} /> {t('playground.token.unknownToken')}
                    </span>
                  )
                )}
              </div>
            )}

            {/* Presets button */}
            {matchedRouter && (
              <button
                className={`btn${showPresetsPanel ? ' btn-primary' : ''}`}
                onClick={() => setShowPresetsPanel(!showPresetsPanel)}
                style={{ fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: 5 }}
              >
                <BookOpen size={13} /> {t('playground.presets.button')} {presets.length > 0 ? `(${presets.length})` : ''}
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Body */}
      <div ref={bodyRef} style={{ display: 'flex', gap: 16, flex: 1, minHeight: 0, padding: '0 32px 24px' }}>

        {/* Presets sidebar */}
        {showPresetsPanel && matchedRouter && (
          <div className="card" style={{ width: 250, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0, flexShrink: 0 }}>
            <div style={{ padding: '10px 14px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <span style={{ fontSize: '0.84rem', fontWeight: 600 }}>{t('playground.presets.panelTitle')}</span>
              <button
                onClick={() => setShowSaveForm(!showSaveForm)}
                className="btn"
                style={{ fontSize: '0.72rem', padding: '3px 8px', display: 'flex', alignItems: 'center', gap: 4 }}
              >
                <Save size={11} /> {t('playground.presets.saveCurrent')}
              </button>
            </div>
            {showSaveForm && (
              <div style={{ padding: '8px 12px', borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', display: 'flex', gap: 6 }}>
                <input
                  className="form-input"
                  style={{ flex: 1, padding: '4px 8px', fontSize: '0.78rem' }}
                  placeholder={t('playground.presets.namePlaceholder')}
                  value={savePresetName}
                  onChange={e => setSavePresetName(e.target.value)}
                  onKeyDown={e => { if (e.key === 'Enter') savePreset(); }}
                  autoFocus
                />
                <button className="btn btn-primary" style={{ padding: '4px 8px', fontSize: '0.72rem' }} onClick={savePreset} disabled={!savePresetName.trim()}>{t('playground.presets.save')}</button>
              </div>
            )}
            <div style={{ flex: 1, overflowY: 'auto', padding: '6px 8px' }}>
              {presetsLoading ? (
                <div style={{ textAlign: 'center', padding: 20 }}><span className="spinner" style={{ width: 14, height: 14 }} /></div>
              ) : presets.length === 0 ? (
                <p style={{ margin: 0, padding: '20px 8px', textAlign: 'center', fontSize: '0.78rem', color: 'var(--text-muted)' }}>{t('playground.presets.empty')}</p>
              ) : (
                presets.map(p => (
                  <div key={p.id} style={{ display: 'flex', alignItems: 'center', gap: 4, padding: '5px 6px', borderRadius: 5, marginBottom: 2 }}
                    onMouseEnter={e => (e.currentTarget as HTMLDivElement).style.background = 'var(--bg-elevated)'}
                    onMouseLeave={e => (e.currentTarget as HTMLDivElement).style.background = 'transparent'}
                  >
                    <button onClick={() => loadPreset(p)}
                      style={{ background: 'none', border: 'none', cursor: 'pointer', textAlign: 'left', flex: 1, fontSize: '0.8rem', color: 'var(--text-primary)', padding: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                      {p.name}
                    </button>
                    <button onClick={() => deletePreset(p.id)} className="btn-icon danger" style={{ padding: 3, flexShrink: 0 }} title={t('playground.presets.delete')}>
                      <Trash2 size={11} />
                    </button>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {/* Main area */}
        {mode === 'single' ? (
          <>
            {/* Chat card */}
            <div className="card" style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
              {/* Streaming-disabled banner */}
              {streamingDisabled && (
                <div
                  data-testid="streaming-disabled-banner"
                  style={{
                    display: 'flex', alignItems: 'flex-start', gap: 10,
                    padding: '10px 16px',
                    background: 'color-mix(in srgb, var(--warning) 10%, transparent)',
                    borderBottom: '1px solid color-mix(in srgb, var(--warning) 40%, transparent)',
                    flexShrink: 0,
                  }}
                >
                  <AlertTriangle size={15} style={{ color: 'var(--warning)', flexShrink: 0, marginTop: 1 }} />
                  <p style={{ margin: 0, fontSize: '0.78rem', color: 'var(--text-secondary)', lineHeight: 1.45 }}>
                    <strong style={{ color: 'var(--warning-text)' }}>{t('playground.streamingDisabled.banner')}</strong> — {t('playground.streamingDisabled.bannerBody')}
                  </p>
                </div>
              )}
              {/* Controls */}
              <div style={{ borderBottom: '1px solid var(--border)', background: 'var(--bg-surface)', flexShrink: 0 }}>
                <button onClick={() => setSystemPromptOpen(!systemPromptOpen)}
                  style={{ width: '100%', padding: '8px 16px', background: 'none', border: 'none', cursor: 'pointer', display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: '0.8rem', color: 'var(--text-secondary)' }}>
                  <span style={{ fontWeight: 600 }}>{t('playground.systemPrompt')}</span>
                  <span style={{ transform: systemPromptOpen ? 'rotate(90deg)' : 'none', transition: 'transform 0.15s', display: 'inline-block', fontSize: '0.65rem' }}>▶</span>
                </button>
                {systemPromptOpen && (
                  <div style={{ padding: '0 16px 10px' }}>
                    <textarea className="form-input" rows={3} aria-label={t('playground.systemPrompt')}
                      style={{ width: '100%', resize: 'vertical', fontFamily: 'inherit', fontSize: '0.85rem', boxSizing: 'border-box' }}
                      value={systemPrompt} onChange={e => setSystemPrompt(e.target.value)} />
                  </div>
                )}
                <div className="playground-params" style={{ padding: '6px 16px 10px', display: 'flex', gap: 12, alignItems: 'center', flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                    <label style={{ fontSize: '0.75rem', color: 'var(--text-muted)', whiteSpace: 'nowrap' }}>{t('playground.model')}</label>
                    <SearchableSelect
                      ariaLabel={t('playground.model')}
                      options={[{ value: '', label: t('playground.modelPlaceholder') }, ...modelChoices(selectedModelId)]}
                      value={selectedModelId}
                      onChange={setSelectedModelId}
                      placeholder={t('playground.modelPlaceholder')}
                      style={{ fontSize: '0.78rem', minWidth: 180 }}
                    />
                  </div>
                  {noTarget && <ModelListNotice state={modelsState} empty />}
                  <ParamSlider label={t('playground.params.temp')} value={temperature} min={0} max={2} step={0.1} onChange={setTemperature} onClear={() => setTemperature(null)} />
                  <ParamSlider label={t('playground.params.maxTokens')} value={maxTokens} min={64} max={8192} step={64} onChange={setMaxTokens} />
                  <ParamSlider label={t('playground.params.topP')} value={topP} min={0} max={1} step={0.05} onChange={setTopP} />
                  <Toggle
                    testId="stream-toggle"
                    checked={streamingDisabled ? false : streamEnabled}
                    disabled={streamingDisabled}
                    onChange={setStreamEnabled}
                    label={<span style={{ display: 'inline-flex', alignItems: 'center', gap: 5, whiteSpace: 'nowrap' }}>
                      {t('playground.stream')}
                      {streamingDisabled && (
                        <AlertTriangle size={12} style={{ color: 'var(--warning)' }} aria-label={t('playground.streamingDisabled.ariaLabel')} />
                      )}
                    </span>}
                  />
                  {messages.length > 0 && (
                    <button type="button" className="btn btn-secondary btn-sm" style={{ marginInlineStart: 'auto' }} onClick={() => { setMessages([]); setShowRaw({}); setDebugTraceHistory([]); }}>{t('playground.clear')}</button>
                  )}
                </div>
              </div>

              {/* Messages */}
              <div style={{ flex: 1, overflowY: 'auto', padding: 20, display: 'flex', flexDirection: 'column', gap: 14 }}>
                {displayMessages.length === 0 ? (
                  <div style={{ margin: 'auto' }}>
                    <EmptyState compact title={t('playground.empty.noMessages')} {...(!canSend ? { description: t('playground.empty.enterToken') } : {})} />
                  </div>
                ) : (
                  displayMessages.map((msg, i) => {
                    const isAssistant = msg.role === 'assistant';
                    const raw = isAssistant && showRaw[i] ? msg.raw : undefined;
                    return (
                      <div key={i} style={{ alignSelf: isAssistant ? 'flex-start' : 'flex-end', maxWidth: '85%', ...(raw ? { width: '85%' } : {}), minWidth: 0, display: 'flex', flexDirection: 'column', alignItems: isAssistant ? 'flex-start' : 'flex-end' }}>
                        {isAssistant && msg.thinking && (
                          <details open={loading && i === displayMessages.length - 1} style={{ marginBottom: 5, width: '100%' }}>
                            <summary style={{ cursor: 'pointer', fontSize: '0.72rem', color: 'var(--text-muted)', padding: '3px 10px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, display: 'inline-flex', alignItems: 'center', gap: 4, userSelect: 'none' }}>
                              {t('playground.reasoning')} {loading && i === displayMessages.length - 1 && <span className="spinner" style={{ width: 10, height: 10, borderWidth: 1.5 }} />}
                            </summary>
                            <div style={{ marginTop: 4, padding: '10px 14px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 8, fontSize: '0.82rem', color: 'var(--text-secondary)', fontStyle: 'italic', whiteSpace: 'pre-wrap', lineHeight: 1.55 }}>
                              {msg.thinking}
                            </div>
                          </details>
                        )}
                        <div style={{
                          background: isAssistant ? 'var(--bg-elevated)' : 'var(--primary)',
                          color: isAssistant ? 'var(--text-primary)' : 'var(--on-accent)',
                          padding: '10px 14px',
                          borderRadius: isAssistant ? '16px 16px 16px 4px' : '16px 16px 4px 16px',
                          border: isAssistant ? '1px solid var(--border)' : 'none',
                          fontSize: '0.9rem', lineHeight: 1.5,
                          ...(raw ? { width: '100%' } : {}), minWidth: 0, maxWidth: '100%',
                        }}>
                          {raw ? <ResponseObjectView {...raw} /> : isAssistant ? (
                            /* v8 ignore start */
                            // ponytail: blocked with no content → show blockMessage as plain text
                            (msg.blocked && !msg.content)
                              ? <span style={{ whiteSpace: 'pre-wrap' }}>{msg.blocked.blockMessage ?? t('playground.blockedDefault')}</span>
                              : msg.raw && !msg.content
                                ? <NoText />
                                : (typeof msg.content === 'string'
                                  ? <MdContent>{msg.content}</MdContent>
                                  : <MdContent>{(msg.content as ContentPart[]).filter(c => c.type === 'text').map(c => c.text!).join('')}</MdContent>)
                            /* v8 ignore stop */
                          ) : (
                            typeof msg.content === 'string'
                              ? <span style={{ whiteSpace: 'pre-wrap' }}>{msg.content}</span>
                              : (
                                <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                                  {(msg.content as ContentPart[]).map((c, idx) => (
                                    c.type === 'text' ? <span key={idx}>{c.text}</span> :
                                    /* v8 ignore next */
                                    c.type === 'image_url' ? <img key={idx} src={c.image_url!.url} alt={t('playground.attachedImageAlt')} style={{ maxWidth: 200, borderRadius: 8 }} /> : null
                                  ))}
                                </div>
                              )
                          )}
                        </div>
                        <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 4, fontSize: '0.7rem', color: 'var(--text-muted)', flexWrap: 'wrap' }}>
                          {isAssistant && msg.model
                            ? <span>{msg.model}</span>
                            : <span style={{ textTransform: 'capitalize' }}>{msg.role}</span>}
                          {isAssistant && (msg.inputTokens || msg.outputTokens) ? (
                            /* v8 ignore next 3 */
                            <span style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, padding: '1px 5px', fontFamily: 'monospace' }}>
                              tokens: {(msg.inputTokens ?? 0) + (msg.outputTokens ?? 0)}{msg.costUsd !== undefined && <> | <CostValue usd={msg.costUsd} billing={msg.billing} /></>}
                            </span>
                          ) : null}
                          {isAssistant && (msg.guardrailInputTokens || msg.guardrailOutputTokens) ? (
                            /* v8 ignore next 3 */
                            <span title={t('playground.compare.guardrailTokensTitle')} style={{ background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 4, padding: '1px 5px', fontFamily: 'monospace' }}>
                              guardrail: {(msg.guardrailInputTokens ?? 0) + (msg.guardrailOutputTokens ?? 0)}
                            </span>
                          ) : null}
                          {isAssistant && msg.latencyMs ? <span>{isCaptureMode() ? CAPTURE_MSG_LATENCY_MS : msg.latencyMs}ms</span> : null}
                          {/* Truncation badge — response cut off by max_tokens */}
                          {isAssistant && msg.finishReason === 'length' && <TurnBadge testId="truncation-badge" label={t('playground.truncated')} />}
                          {isAssistant && msg.raw?.interrupted && <TurnBadge testId="interrupted-badge" label={t('common.responseView.interruptedBadge')} />}
                          {/* Buffered-by-guardrail note */}
                          {isAssistant && streamingDisabled && !msg.blocked && (
                            <span
                              data-testid="buffered-note"
                              style={{
                                display: 'inline-flex', alignItems: 'center', gap: 3,
                                background: 'color-mix(in srgb, var(--warning) 8%, transparent)',
                                border: '1px solid color-mix(in srgb, var(--warning) 30%, transparent)',
                                borderRadius: 4, padding: '1px 6px',
                                color: 'var(--text-muted)',
                              }}
                            >
                              <AlertTriangle size={10} style={{ color: 'var(--warning)' }} /> {t('playground.bufferedNote')}
                            </span>
                          )}
                          {isAssistant && msg.raw && <RawToggle shown={!!raw} onToggle={() => setShowRaw(prev => ({ ...prev, [i]: !prev[i] }))} />}
                        </div>
                      </div>
                    );
                  })
                )}
                {loading && (
                  <div style={{ alignSelf: 'flex-start', padding: '10px 14px', background: 'var(--bg-elevated)', borderRadius: '16px 16px 16px 4px', border: '1px solid var(--border)' }}>
                    <span className="spinner" style={{ width: 14, height: 14, borderWidth: 2 }} />
                  </div>
                )}
                {error && (
                  <div style={{ alignSelf: 'center', background: 'color-mix(in srgb, var(--danger) 10%, transparent)', color: 'var(--danger)', padding: '8px 12px', borderRadius: 8, fontSize: '0.8rem', display: 'flex', alignItems: 'center', gap: 6, maxWidth: '100%', minWidth: 0, overflowWrap: 'anywhere' }}>
                    <AlertCircle size={14} style={{ flexShrink: 0 }} /> {error}
                  </div>
                )}
                <div ref={endRef} />
              </div>

              {/* Input */}
              <div style={{ padding: 16, borderTop: '1px solid var(--border)', background: 'var(--bg-surface)' }}>
                {attachedImage && (
                  <div style={{ marginBottom: 10 }}>
                    <div style={{ position: 'relative', display: 'inline-block' }}>
                      <img src={attachedImage} alt={t('playground.attachmentAlt')} style={{ width: 56, height: 56, objectFit: 'cover', borderRadius: 6, border: '1px solid var(--border)' }} />
                      <button className="btn-icon danger" style={{ position: 'absolute', top: -5, right: -5, padding: 2, background: 'var(--bg-elevated)' }} onClick={() => setAttachedImage(null)}>
                        <span style={{ fontSize: '0.8rem', fontWeight: 'bold' }}>×</span>
                      </button>
                    </div>
                  </div>
                )}
                <div style={{ display: 'flex', gap: 8, alignItems: 'flex-end' }}>
                  <input type="file" accept="image/*" style={{ display: 'none' }} ref={fileInputRef} onChange={handleFileAttach} />
                  <button className="btn-icon" title={t('playground.attachImage')} onClick={() => fileInputRef.current?.click()}><Paperclip size={17} /></button>
                  <textarea
                    className="form-input"
                    rows={2}
                    placeholder={t('playground.inputPlaceholder')}
                    aria-label={t('playground.messageLabel')}
                    style={{ flex: 1, resize: 'none', fontFamily: 'inherit' }}
                    value={input}
                    onChange={e => setInput(e.target.value)}
                    onKeyDown={e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); handleSend(); } }}
                  />
                  {loading
                    ? <button className="btn btn-danger" onClick={handleStop} aria-label={t('playground.compare.stop')}><Square size={15} /></button>
                    : <button className="btn btn-primary" data-testid="playground-send-button" aria-label={t('playground.send')} onClick={handleSend} disabled={!input.trim() || !canSend || noTarget} title={noTarget ? t('common.blockedModel.none') : undefined}><Send size={15} /></button>
                  }
                </div>
              </div>
            </div>

            {/* Debug sidebar */}
            {showDebugSidebar && (
              <>
                <div
                  role="separator"
                  aria-orientation="vertical"
                  aria-label={t('playground.debug.resize')}
                  aria-valuemin={minDebugWidth(bodyWidth)}
                  aria-valuemax={maxDebugWidth(bodyWidth)}
                  aria-valuenow={effectiveDebugWidth}
                  tabIndex={0}
                  data-testid="debug-resize-handle"
                  title={t('playground.debug.resize')}
                  onPointerDown={startDebugResize}
                  onKeyDown={onDebugResizeKey}
                  onDoubleClick={() => setDebugWidthClamped(DEBUG_DEFAULT)}
                  style={{ width: 8, margin: '0 -12px', cursor: 'col-resize', flexShrink: 0, touchAction: 'none', alignSelf: 'stretch', zIndex: 1, display: 'flex', justifyContent: 'center' }}
                >
                  <div style={{ width: 2, height: '100%', background: 'var(--border)', borderRadius: 2 }} />
                </div>
                <div className="card" data-testid="debug-panel" style={{ width: effectiveDebugWidth, flexShrink: 0, minWidth: 0, display: 'flex', flexDirection: 'column', overflow: 'hidden', padding: 0 }}>
                  <div style={{ padding: '12px 16px', borderBottom: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <h3 style={{ margin: 0, fontSize: '0.9rem', fontWeight: 600 }}>{t('playground.debug.title')}</h3>
                    <div style={{ display: 'flex', gap: 6 }}>
                      {debugTraceHistory.length > 0 && (
                        <button onClick={() => setDebugTraceHistory([])} style={{ fontSize: '0.7rem', color: 'var(--text-muted)', background: 'none', border: 'none', cursor: 'pointer', padding: '2px 6px' }}>{t('playground.debug.clear')}</button>
                      )}
                      <button onClick={() => setShowDebugSidebar(false)} className="btn-icon" style={{ padding: 4 }} title={t('playground.debug.hide')} aria-label={t('playground.debug.hide')} data-testid="debug-collapse"><ChevronRight size={15} /></button>
                    </div>
                  </div>
                  <div style={{ flex: 1, overflowY: 'auto', overflowX: 'hidden', padding: 12, background: 'var(--bg-base)', minWidth: 0, overflowWrap: 'break-word' }}>
                    <div ref={debugTopRef} />
                    {debugTraceHistory.length === 0 ? (
                      <div style={{ textAlign: 'center', padding: '30px 10px', color: 'var(--text-muted)' }}>
                        <p style={{ margin: 0, fontSize: '0.82rem' }}>{t('playground.debug.empty')}</p>
                        <p style={{ margin: '6px 0 0', fontSize: '0.75rem' }}>{t('playground.debug.emptyHint')}</p>
                      </div>
                    ) : (
                      // Newest turn first: the one you just sent is the one you want to read.
                      [...debugTraceHistory.entries()].reverse().map(([i, traces]) => {
                        /* v8 ignore next */
                        if (!traces) return null;
                        return (
                          <div key={i} style={{ marginBottom: 14 }}>
                            <TraceSummary
                              trace={traces as TraceEntry[]}
                              turn={i + 1}
                              collapsible
                              defaultOpen={i === debugTraceHistory.length - 1}
                            >
                              <details>
                                <summary style={{ cursor: 'pointer', fontSize: '0.78rem', color: 'var(--text-muted)', padding: '6px 10px', background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 6, userSelect: 'none', display: 'flex', alignItems: 'center', gap: 5 }}>
                                  {t('playground.debug.turnTraceLog', { turn: i + 1 })}
                                </summary>
                                <div style={{ marginTop: 6, padding: 10, background: 'var(--bg-surface)', border: '1px solid var(--border)', borderRadius: 6, fontSize: '0.83rem' }}>
                                  <TraceLog entries={traces as TraceEntry[]} collapsed />
                                </div>
                              </details>
                            </TraceSummary>
                          </div>
                        );
                      })
                    )}
                  </div>
                </div>
              </>
            )}
            {!showDebugSidebar && (
              <button onClick={() => setShowDebugSidebar(true)} className="card" data-testid="debug-expand"
                style={{ flexShrink: 0, width: 36, padding: 0, cursor: 'pointer', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-secondary)' }}
                title={t('playground.debug.show')} aria-label={t('playground.debug.show')}>
                <ChevronLeft size={18} />
              </button>
            )}
          </>
        ) : (
          <ComparePanel
            apiKey={apiKey}
            apiKeyB={apiKeyB}
            systemPrompt={systemPrompt}
            modelChoices={modelChoices}
            compareModelA={compareModelA}
            compareModelB={compareModelB}
            setCompareModelA={setCompareModelA}
            setCompareModelB={setCompareModelB}
          />
        )}
      </div>
    </div>
  );
}
