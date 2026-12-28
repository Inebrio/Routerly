import { useTranslation } from 'react-i18next';
import { Facts } from './Facts';

/** The entries of the forwarded lane, other than `passthrough:forwarded-unread` (RLY-703). */
export const FORWARDED_ENTRIES = ['passthrough:request', 'passthrough:upstream', 'passthrough:outcome', 'passthrough:unreadable'];

/**
 * Body of the titled box of a forwarded-lane entry. `blockedBy` arrives already in words.
 * The model of a forwarded call is named for what it does there: the call goes to its provider with its key,
 * also on paths that use no model (`/v1/files`).
 */
export function ForwardedTraceBody({ message, d, blockedBy }: { message: string; d: Record<string, unknown>; blockedBy: string | undefined }) {
  const { t } = useTranslation();
  const call = d.method ? <div className="mono" style={{ fontSize: '0.8rem' }}>{String(d.method)} {String(d.path ?? '')}</div> : null;
  if (message === 'passthrough:upstream') {
    return <Facts items={[
      [t('usage.record.fields.httpStatus'), String(d.status ?? '')],
      [t('usage.record.fields.latency'), t('common.trace.ms', { value: String(d.durationMs ?? '') })],
      ...(d.modelId ? [[t('common.trace.forwarded.connectionModel'), String(d.modelId)] as [string, string]] : []),
    ]} />;
  }
  if (message === 'passthrough:outcome') {
    // The box title already says «Outcome»: the value stands alone.
    return <>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{t(`timeline.outcomes.${String(d.outcome)}`, { defaultValue: String(d.outcome) })}</div>
      {blockedBy && <Facts items={[[t('usage.record.fields.blockedBy'), blockedBy]]} />}
    </>;
  }
  if (message === 'passthrough:unreadable') {
    return <>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{t(`common.trace.forwarded.reason.${String(d.reason)}`, { defaultValue: String(d.reason) })}</div>
      {call}
    </>;
  }
  return call;
}
