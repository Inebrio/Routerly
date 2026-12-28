/**
 * The paths the gateway forwards as they are (everything that has no route of its own) and that
 * it knows how to read (RLY-636). The one table of them: where the text of the request and of the
 * answer is. A path or method that is not here cannot be read, so it is refused while a router has
 * text checks on, unless the router authorises it to go out unread (RLY-702). Whether a call is
 * measured is `requestTypeFromPath`, not a field of this table.
 *
 * Matching is exact on the raw path, with no decoding and no normalisation: the table holds the
 * canonical form, so any other spelling is "not in the table" and can never dodge the checks.
 */

/** Content the gateway never inspects in a format, shown to the operator. */
export type ForwardedNotInspected = 'image' | 'audio' | 'file' | 'encrypted';

/**
 * Why something of a forwarded call left unread because the router authorises it (RLY-703): the
 * only refusals `forwardUnreadableRequests` lifts.
 */
export const FORWARDED_UNREAD_REASONS = ['path_not_supported', 'token_input', 'previous_response_id', 'response_content_type'] as const;
export type ForwardedUnreadReason = (typeof FORWARDED_UNREAD_REASONS)[number];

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

/** Last segments of the formats a provider also serves under other addresses. */
const ALIASED_PATHS = [
  ...FORWARDED_FORMATS.map((f) => f.path.replace(/^\/v1/, '')),
  '/chat/completions',
  '/completions',
  '/responses',
  '/messages',
];

const ENCODED = /%[0-9a-f]{2}/i;
const TRAILING_BLANKS = /[\u0000-\u0020\u007f]+$/;
const TRAILING_DOTS = /[\u0000-\u0020\u007f.]+$/;

/**
 * True when `path` is not in the table but a provider could read it as a format that is, or as a
 * completion or message call: another prefix, spelling or encoding of it. Such a path is never
 * forwarded unread, whatever the router authorises (RLY-702). A path that cannot be decoded is
 * treated the same. `path` has no query string.
 */
export function isForwardedPathAlias(path: string): boolean {
  if (FORWARDED_FORMATS.some((f) => f.path === path)) return false;
  let decoded: string;
  try {
    // Appended to an origin, as the upstream URL is built: a leading `//` stays part of the path.
    decoded = new URL(`http://x${path}`).pathname;
    for (let i = 0; i < 3 && (i === 0 ? decoded.includes('%') : ENCODED.test(decoded)); i++) {
      decoded = decodeURIComponent(decoded);
    }
  } catch {
    return true;
  }
  if (ENCODED.test(decoded)) return true;
  const segments: string[] = [];
  for (const raw of decoded.toLowerCase().replace(/\\/g, '/').split(/[?#]/)[0]!.split('/')) {
    const segment = raw.split(';')[0]!.replace(TRAILING_BLANKS, '');
    if (segment === '..') segments.pop();
    else if (segment !== '.') {
      const name = segment.replace(TRAILING_DOTS, '');
      if (name) segments.push(name);
    }
  }
  const canonical = `/${segments.join('/')}`;
  return ALIASED_PATHS.some((suffix) => canonical.endsWith(suffix));
}

/** The format of a forwarded call, or undefined when the gateway cannot read it. `path` has no query string. */
export function forwardedFormat(method: string, path: string): ForwardedFormat | undefined {
  return FORWARDED_FORMATS.find((f) => f.method === method && f.path === path);
}
