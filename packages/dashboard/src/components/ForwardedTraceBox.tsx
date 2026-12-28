import { useTranslation } from 'react-i18next';
import { Facts } from './Facts';

/** The entries of the forwarded lanes, other than `passthrough:forwarded-unread` (RLY-703). */
export const FORWARDED_ENTRIES = ['passthrough:request', 'passthrough:upstream', 'passthrough:outcome', 'passthrough:unreadable'];

/**
 * Body of the titled box of a forwarded-lane entry. `blockedBy` arrives already in words.
 * Two lanes write these entries. `lane: 'connection'` (`passthrough.ts`) calls the provider with the key and
 * address of a configured model, also on paths that use no model (`/v1/files`), and the box says so.
 * The slug lane (`router-passthrough.ts`) uses the client's key and the address of the API format:
 * its `modelId` is only the model the client asked for.
 */
export function ForwardedTraceBody({ message, d, blockedBy }: { message: string; d: Record<string, unknown>; blockedBy: string | undefined }) {
  const { t } = useTranslation();
  const call = d.method ? <div className="mono" style={{ fontSize: '0.8rem' }}>{String(d.method)} {String(d.path ?? '')}</div> : null;
  const connection = d.lane === 'connection';
  const model: [string, string][] = d.modelId
    ? [[t(connection ? 'common.trace.forwarded.connectionModel' : 'common.trace.model'), String(d.modelId)]]
    : [];
  if (message === 'passthrough:upstream') {
    return <Facts items={[
      [t('usage.record.fields.httpStatus'), String(d.status ?? '')],
      [t('usage.record.fields.latency'), t('common.trace.ms', { value: String(d.durationMs ?? '') })],
      ...model,
      ...(!connection && typeof d.stream === 'boolean'
        ? [[t('common.trace.fact.stream'), t(d.stream ? 'callConfig.trace.yes' : 'callConfig.trace.no')] as [string, string]] : []),
    ]} />;
  }
  if (message === 'passthrough:outcome') {
    // The box title already says «Outcome»: the value stands alone.
    const facts: [string, string][] = [
      ...(connection ? [] : model),
      ...(blockedBy ? [[t('usage.record.fields.blockedBy'), blockedBy] as [string, string]] : []),
    ];
    return <>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{t(`timeline.outcomes.${String(d.outcome)}`, { defaultValue: String(d.outcome) })}</div>
      {facts.length > 0 && <Facts items={facts} />}
    </>;
  }
  if (message === 'passthrough:unreadable') {
    return <>
      <div style={{ fontSize: '0.85rem', color: 'var(--text-secondary)' }}>{t(`common.trace.forwarded.reason.${String(d.reason)}`, { defaultValue: String(d.reason) })}</div>
      {call}
    </>;
  }
  return <>
    {call}
    {d.family ? <Facts items={[[t('common.trace.forwarded.family'),
      d.family === 'unknown' ? t('privacy.value.unknown') : String(d.family)]]} /> : null}
  </>;
}
