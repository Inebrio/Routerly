import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { getExperiments, getRouters, getTimelineGroup, getTrace, getUsageRecord, type ApiError, type MaskedExperiment, type Router, type TraceEntry, type UsageRecord } from '../api';
import { useLiveTraces } from './useLiveTraces';
import { useAuth } from '../AuthContext';

/**
 * What a call id stands for (ROUT-855). It is a record id, or the trace id of a request still being served: that
 * one shows its steps live, and when it ends the view moves to the call that answered. Shared by the call page and
 * the side panel of the Usage page (ROUT-991).
 */
export type UsageCallView =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'record'; record: UsageRecord }
  | { kind: 'live'; trace: TraceEntry[] }
  | { kind: 'missing' }
  | { kind: 'error'; message: string };

type Resolved = Exclude<UsageCallView, { kind: 'loading' } | { kind: 'forbidden' }> | { kind: 'redirect'; recordId: string };

/** A request that just ended may reach the usage store a moment later: wait this many poll cycles before "not found". */
const MAX_PENDING_CYCLES = 3;

const notFound = (e: unknown): boolean => (e as ApiError).status === 404;

/** Decide by the trace, not by the record: a retry leaves the failed attempt's record while the request is still going. */
async function resolve(id: string, pending: { n: number }): Promise<Resolved> {
  let record: UsageRecord | undefined;
  try { record = await getUsageRecord(id); } catch (e) { if (!notFound(e)) throw e; }
  if (record && record.id === id) return { kind: 'record', record };

  // The id is a trace id from here on.
  let live: { trace: TraceEntry[]; open?: boolean } | undefined;
  try { live = await getTrace(id); } catch (e) { if (!notFound(e)) throw e; }
  if (live?.open) { pending.n = 0; return { kind: 'live', trace: live.trace }; }

  let group;
  try { group = await getTimelineGroup(id); } catch (e) { if (!notFound(e)) throw e; }
  const withRecord = [...(group?.events ?? [])].reverse().filter(ev => ev.recordId);
  const target = withRecord.find(ev => ev.final) ?? withRecord[0];
  if (target?.recordId) return { kind: 'redirect', recordId: target.recordId };
  if (record) return { kind: 'redirect', recordId: record.id };

  if (live && pending.n++ < MAX_PENDING_CYCLES) return { kind: 'live', trace: live.trace };
  return { kind: 'missing' };
}

/** `onRedirect` moves the caller to the record that answered (the page changes its URL, the panel its `?call=`). */
export function useUsageCall(id: string | undefined, onRedirect: (recordId: string) => void) {
  const { t } = useTranslation();
  const { can } = useAuth();
  // The call, its trace and the router names each need their own read permission: nothing is asked without it.
  const canRead = can('report:read');
  const [view, setView] = useState<UsageCallView>({ kind: 'loading' });
  const [routers, setRouters] = useState<Router[]>([]);
  const [experiments, setExperiments] = useState<MaskedExperiment[]>([]);
  const pending = useRef({ n: 0 });
  const redirect = useRef(onRedirect);
  redirect.current = onRedirect;

  useEffect(() => { if (canRead && can('router:read')) getRouters().then(setRouters).catch(console.error); }, [canRead, can]);

  // Experiment names and tokens, in parallel with the call and never blocking it; nothing is asked without the permission.
  useEffect(() => { if (canRead && can('experiments:read')) getExperiments().then(setExperiments).catch(console.error); }, [canRead, can]);

  const load = useCallback(async (): Promise<void> => {
    if (!id || !canRead) return;
    try {
      const next = await resolve(id, pending.current);
      if (next.kind === 'redirect') redirect.current(next.recordId);
      else setView(next);
    } catch (e) {
      setView({ kind: 'error', message: e instanceof Error ? e.message : t('usage.record.errors.loadFailed') });
    }
  }, [id, t, canRead]);

  useEffect(() => {
    pending.current = { n: 0 };
    setView({ kind: 'loading' });
    void load();
  }, [load]);

  useLiveTraces(canRead && view.kind === 'live', load, id);

  const retry = useCallback(() => { setView({ kind: 'loading' }); void load(); }, [load]);
  return { view: canRead ? view : { kind: 'forbidden' } as const, routers, experiments, retry };
}
