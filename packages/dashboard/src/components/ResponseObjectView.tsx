import { Fragment, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { CopyButton } from './CopyButton';
import { Pagination } from './Pagination';
import type { ReceivedChunk } from '../utils/chatReply';

const CHUNKS_PER_PAGE = 50;

/** A string as in JSON, except that its line breaks and tabs are drawn as such: text and code read as written. */
function readableString(value: string): string {
  const parts = value.split(/(\r?\n|\t)/);
  const body = parts.map((p, i) => (i % 2 === 0 ? JSON.stringify(p).slice(1, -1) : p === '\t' ? '\t' : '\n')).join('');
  return `"${body}"`;
}

function Scalar({ value }: { value: unknown }) {
  if (typeof value === 'string') return <span className="json-string">{readableString(value)}</span>;
  return <span className="json-literal">{JSON.stringify(value) ?? 'null'}</span>;
}

/** One value of the object, one block per key: wrapped and multi-line text stays aligned under its key. */
function JsonNode({ value, name, last }: { value: unknown; name?: string; last: boolean }) {
  const label: ReactNode = name === undefined ? null : <><span className="json-key">{JSON.stringify(name)}</span>: </>;
  const comma = last ? '' : ',';
  const isList = Array.isArray(value);
  const entries: Array<[string | undefined, unknown]> | undefined = isList
    ? (value as unknown[]).map((v) => [undefined, v])
    : value !== null && typeof value === 'object' ? Object.entries(value).filter(([, v]) => v !== undefined) : undefined;
  if (!entries) return <div>{label}<Scalar value={value} />{comma}</div>;
  const [open, close] = isList ? ['[', ']'] : ['{', '}'];
  if (entries.length === 0) return <div>{label}{open}{close}{comma}</div>;
  return (
    <Fragment>
      <div>{label}{open}</div>
      <div className="json-children">
        {entries.map(([k, v], i) => <JsonNode key={k ?? i} value={v} {...(k !== undefined ? { name: k } : {})} last={i === entries.length - 1} />)}
      </div>
      <div>{close}{comma}</div>
    </Fragment>
  );
}

export interface ResponseObjectViewProps {
  /** The recomposed answer; absent when the reply carried no answer data. */
  response?: unknown;
  /** The stream as received; only where the reply was read here (Playground). */
  chunks?: ReceivedChunk[];
  /** The stream stopped before the end. */
  interrupted?: boolean;
  /** Error reported inside the stream. */
  error?: string;
  /** One already-translated line about the origin of the object. */
  note?: string;
}

/**
 * The technical view of a model answer (ROUT-892): one object, indented and coloured,
 * with a copy button; the stream chunks are a second view, never the default.
 */
export function ResponseObjectView({ response, chunks, interrupted, error, note }: ResponseObjectViewProps) {
  const { t } = useTranslation();
  const [view, setView] = useState<'response' | 'chunks'>('response');
  const [page, setPage] = useState(1);
  const [copyError, setCopyError] = useState('');
  const total = chunks?.length ?? 0;
  const showChunks = view === 'chunks' && total > 0;
  const totalPages = Math.max(1, Math.ceil(total / CHUNKS_PER_PAGE));
  const current = Math.min(page, totalPages);
  const first = (current - 1) * CHUNKS_PER_PAGE;
  const copyText = showChunks
    ? chunks!.map((c) => c.data).join('\n')
    : response === undefined ? '' : JSON.stringify(response, null, 2);

  return (
    <div className="response-view">
      <div className="response-view-bar">
        {total > 0 ? (
          <div className="segmented" role="group" aria-label={t('common.responseView.viewLabel')}>
            {(['response', 'chunks'] as const).map((v) => (
              <button key={v} type="button" className={`segmented-item${view === v ? ' is-active' : ''}`} aria-pressed={view === v} onClick={() => setView(v)}>
                {v === 'response' ? t('common.responseView.response') : t('common.responseView.chunks', { n: total })}
              </button>
            ))}
          </div>
        ) : <span className="response-view-title">{t('common.responseView.title')}</span>}
        {copyText && <CopyButton key={view} text={copyText} onError={setCopyError} small />}
      </div>
      {copyError && <div className="form-error">{copyError}</div>}
      {interrupted && <div className="notice-warning" role="status">{t('common.responseView.interrupted')}</div>}
      {error && <div className="notice-warning" role="status">{t('common.responseView.streamError', { message: error })}</div>}
      {note && <div className="response-view-note">{note}</div>}
      {showChunks ? (
        <>
          <div className="table-wrap trace-block" tabIndex={0} aria-label={t('common.responseView.chunksLabel')}>
            <table className="table-compact response-chunks">
              <thead>
                <tr>
                  <th scope="col">{t('common.responseView.order')}</th>
                  <th scope="col">{t('common.responseView.arrival')}</th>
                  <th scope="col">{t('common.responseView.chunk')}</th>
                </tr>
              </thead>
              <tbody>
                {chunks!.slice(first, first + CHUNKS_PER_PAGE).map((c, i) => (
                  <tr key={first + i}>
                    <td>{first + i + 1}</td>
                    <td><bdi dir="ltr">+{c.at} ms</bdi></td>
                    <td><div className="mono response-chunk-data" dir="ltr">{c.data}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={current} totalPages={totalPages} onPage={setPage} total={t('common.responseView.total', { n: total })} />
        </>
      ) : response === undefined ? (
        <div className="response-view-note">{t('common.responseView.noResponse')}</div>
      ) : (
        // JSON reads left to right in every language.
        <div className="trace-block mono response-object" dir="ltr" tabIndex={0} role="region" aria-label={t('common.responseView.title')}>
          <JsonNode value={response} last />
        </div>
      )}
    </div>
  );
}
