/**
 * The paths the gateway forwards as they are (everything that has no route of its own) and that
 * it knows how to read (RLY-636). The one table of them: where the text of the request and of the
 * answer is. A path or method that is not here cannot be read, so it is refused while a router has
 * text checks on. Whether a call is measured is `requestTypeFromPath`, not a field of this table.
 *
 * Matching is exact on the raw path, with no decoding and no normalisation: the table holds the
 * canonical form, so any other spelling is "not in the table" and can never dodge the checks.
 */

/** Content the gateway never inspects in a format, shown to the operator. */
export type ForwardedNotInspected = 'image' | 'audio' | 'file' | 'encrypted';

export interface ForwardedTextField {
  name: string;
  /** A request without it cannot be read. */
  required?: boolean;
}

export interface ForwardedFormat {
  method: 'POST';
  path: string;
  /** How the body may be encoded; anything else cannot be read. */
  encodings: readonly ('json' | 'multipart')[];
  /** Request fields that carry text. */
  request: readonly ForwardedTextField[];
  /** Answer fields that carry text; empty: the answer has none. */
  response: readonly string[];
  notInspected: readonly ForwardedNotInspected[];
}

const format = (
  path: string,
  request: readonly ForwardedTextField[],
  response: readonly string[] = [],
  extra: Partial<Pick<ForwardedFormat, 'encodings' | 'notInspected'>> = {},
): ForwardedFormat => ({ method: 'POST', path, encodings: ['json'], notInspected: [], ...extra, request, response });

const TRANSCRIPT = ['text', 'segments[].text', 'words[].word'] as const;

export const FORWARDED_FORMATS: readonly ForwardedFormat[] = [
  format('/v1/completions', [{ name: 'prompt' }, { name: 'suffix' }], ['choices[].text']),
  format('/v1/embeddings', [{ name: 'input', required: true }]),
  format('/v1/rerank', [{ name: 'query', required: true }, { name: 'documents', required: true }], ['results[].document', 'data[].document']),
  format('/v1/moderations', [{ name: 'input', required: true }], [], { notInspected: ['image'] }),
  format('/v1/responses/compact', [{ name: 'input' }, { name: 'instructions' }], ['output'], { notInspected: ['image', 'file', 'encrypted'] }),
  format('/v1/images/generations', [{ name: 'prompt', required: true }], ['data[].revised_prompt'], { notInspected: ['image'] }),
  format('/v1/images/edits', [{ name: 'prompt', required: true }], ['data[].revised_prompt'], { encodings: ['multipart', 'json'], notInspected: ['image'] }),
  format('/v1/audio/speech', [{ name: 'input', required: true }, { name: 'instructions' }], [], { notInspected: ['audio'] }),
  format('/v1/audio/transcriptions', [{ name: 'prompt' }], TRANSCRIPT, { encodings: ['multipart'], notInspected: ['audio'] }),
  format('/v1/audio/translations', [{ name: 'prompt' }], TRANSCRIPT, { encodings: ['multipart'], notInspected: ['audio'] }),
];

/** The format of a forwarded call, or undefined when the gateway cannot read it. `path` has no query string. */
export function forwardedFormat(method: string, path: string): ForwardedFormat | undefined {
  return FORWARDED_FORMATS.find((f) => f.method === method && f.path === path);
}
