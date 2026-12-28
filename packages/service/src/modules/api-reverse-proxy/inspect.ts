/**
 * Reading and rewriting the text of forwarded calls (RLY-636). Given a format of the shared table,
 * a content type and a body, it gives back the text fields, readable and rewritable, or says why
 * the body cannot be read. It judges nothing and forwards nothing: `passthrough.ts` does.
 */
import type { ForwardedFormat, RouterConfig } from '@routerly/shared';
import { joinFragments, mergePolicies, scrubFragments, StreamingScrubber, type EffectivePii } from '../pii/piiScrubber.js';
import { reversiblePiiActive } from '../pii/reversible.js';
import { requestSegments, type TextSegment } from '../guardrails/request-text.js';
import { collectResponsesText, type TextSlot } from '../provider/responses-compat.js';

export const UNREADABLE_CODE = 'security_unreadable_format';

export type UnreadableReason =
  | 'path_not_supported'
  | 'path_alias'
  | 'method_not_supported'
  | 'body_empty'
  | 'body_invalid'
  | 'body_compressed'
  | 'token_input'
  | 'field_unreadable'
  | 'previous_response_id'
  | 'response_content_type'
  | 'response_invalid';

const REASON_TEXT: Record<UnreadableReason, string> = {
  path_not_supported: 'this path is not one the security checks can read',
  path_alias: 'this path is another address of one the security checks can read, or cannot be decoded; call the listed path',
  method_not_supported: 'this method is not one the security checks can read on this path',
  body_empty: 'the request body is empty',
  body_invalid: 'the request body cannot be read in the format of this path',
  body_compressed: 'the request body is compressed',
  token_input: 'the input is numeric tokens, not text',
  field_unreadable: 'a text field is missing or has a type that cannot be read',
  previous_response_id: 'the request refers to text the provider keeps',
  response_content_type: 'the provider answered with a content type the security checks cannot read',
  response_invalid: 'the answer of the provider cannot be read',
};

/** What the router can authorise to go out unread (RLY-702). */
const AUTHORISABLE: ReadonlySet<UnreadableReason> = new Set(['path_not_supported', 'token_input', 'previous_response_id', 'response_content_type']);

export function unreadableMessage(method: string, path: string, reason: UnreadableReason): string {
  const how = AUTHORISABLE.has(reason) ? ' To forward it unread, set forwardUnreadableRequests on the router.' : '';
  return `Security checks are on and cannot read ${method} ${path}: ${REASON_TEXT[reason]} (${reason}).${how}`;
}

const hasTargets = (pii: EffectivePii): boolean => !!(pii.entities?.length || pii.customPatterns?.length);

/** Which side of a call has something that reads text: a rule that only injects steering does not. */
export function textChecks(router: RouterConfig): { request: boolean; response: boolean; piiInput?: EffectivePii; piiOutput?: EffectivePii } {
  const rules = router.guardrails?.rules ?? [];
  const judges = (target: 'request' | 'response'): boolean =>
    rules.some((r) => r.enabled !== false && (r.target === target || r.target === 'both'));
  const policies = router.pii?.policies ?? [];
  const input = mergePolicies(policies, 'input');
  const output = mergePolicies(policies, 'output');
  return {
    request: !!router.guardrails?.detectInjection || judges('request') || hasTargets(input) || reversiblePiiActive(router),
    response: judges('response') || hasTargets(output),
    ...(hasTargets(input) ? { piiInput: input } : {}),
    ...(hasTargets(output) ? { piiOutput: output } : {}),
  };
}

// ─── Text groups ─────────────────────────────────────────────────────────────

/**
 * One text, possibly cut into fragments (words, segments, subtitle lines) that are read together,
 * so that a value split across them is still found.
 */
export type TextGroup = TextSlot[];

/** The text the rules judge: fragments of one group joined by a space, groups by a new line. */
export function textOf(groups: readonly TextGroup[]): string {
  return groups.map((g) => joinFragments(g.map((s) => s.get()))).filter((t) => t !== '').join('\n');
}

/**
 * The segments the request rules check, once redacted. `/v1/responses/compact` carries a conversation and is
 * read like `/v1/responses` (RLY-643); every other path carries no turns: each text is what the user sends.
 */
export function judgedSegments(format: ForwardedFormat, read: { groups: readonly TextGroup[]; json?: Obj }): TextSegment[] {
  if (format.path === '/v1/responses/compact') return requestSegments(read.json);
  return read.groups
    .map((g, message): TextSegment => ({ role: 'user', text: joinFragments(g.map((s) => s.get())), fresh: true, message }))
    .filter((s) => s.text.trim() !== '');
}

/** Redacts every group in place, a value split over the fragments of a group included. */
export function redactGroups(groups: readonly TextGroup[], pii: EffectivePii): { found: string[]; counts: Record<string, number> } {
  const found = new Set<string>();
  const counts: Record<string, number> = {};
  for (const group of groups) {
    const result = scrubFragments(group.map((s) => s.get()), pii);
    if (result.found.length === 0) continue;
    result.found.forEach((e) => found.add(e));
    for (const [entity, n] of Object.entries(result.counts)) counts[entity] = (counts[entity] ?? 0) + n;
    group.forEach((slot, i) => { if (slot.get() !== result.fragments[i]) slot.set(result.fragments[i]!); });
  }
  return { found: [...found], counts };
}

type Obj = Record<string, unknown>;

const isObject = (v: unknown): v is Obj => !!v && typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);

const slot = (holder: Obj | unknown[], key: string | number): TextSlot => {
  const h = holder as Record<string | number, unknown>;
  return { get: () => h[key] as string, set: (v) => { h[key] = v; } };
};

const isTokenList = (v: unknown): boolean =>
  Array.isArray(v) && v.length > 0 && v.every((n) => Number.isInteger(n) && (n as number) >= 0);

/** The one shapes a provider takes token numbers in: a prompt or an embeddings input made only of them. */
const isTokenInput = (path: string, name: string, v: unknown): boolean =>
  ((path === '/v1/completions' && name === 'prompt') || (path === '/v1/embeddings' && name === 'input'))
  && (isTokenList(v) || (Array.isArray(v) && v.length > 0 && v.every(isTokenList)));

// ─── Request ─────────────────────────────────────────────────────────────────

/** `unread`: what went through without being read, because the router authorises it. */
export type ReadRequest =
  | { unreadable: UnreadableReason }
  | { groups: TextGroup[]; json: Obj; unread?: 'token_input' | 'previous_response_id' }
  | { groups: TextGroup[]; form: () => FormData; unread?: undefined };

const fail = (unreadable: UnreadableReason): { unreadable: UnreadableReason } => ({ unreadable });

/**
 * The text fields of a request. `body` is what the parser produced: an object for valid JSON, the
 * raw bytes otherwise. What is forwarded is rebuilt from what was read, so a repeated JSON key or
 * multipart field never has two readings.
 */
export async function readRequest(
  format: ForwardedFormat,
  contentType: string | undefined,
  contentEncoding: string | undefined,
  body: unknown,
  allowUnreadable = false,
): Promise<ReadRequest> {
  if (contentEncoding && contentEncoding.trim().toLowerCase() !== 'identity') return fail('body_compressed');
  if (body === undefined || body === null || ((Buffer.isBuffer(body) || typeof body === 'string') && body.length === 0)) {
    return fail('body_empty');
  }
  const type = (contentType ?? '').split(';')[0]!.trim().toLowerCase();
  if (type === 'multipart/form-data') {
    if (!format.encodings.includes('multipart') || !Buffer.isBuffer(body)) return fail('body_invalid');
    return readMultipart(format, contentType!, body);
  }
  if (!format.encodings.includes('json') || !/^application\/([\w.+-]+\+)?json$/.test(type)) return fail('body_invalid');
  let json: unknown = body;
  if (Buffer.isBuffer(body) || typeof body === 'string') {
    try { json = JSON.parse(body.toString()); } catch { return fail('body_invalid'); }
  }
  if (!isObject(json)) return fail('body_invalid');
  const groups: TextGroup[] = [];
  let unread: 'token_input' | 'previous_response_id' | undefined;
  for (const field of format.request) {
    const value = json[field.name];
    if (value === undefined || value === null) {
      if (field.required) return fail('field_unreadable');
      continue;
    }
    if (isTokenInput(format.path, field.name, value)) {
      if (!allowUnreadable) return fail('token_input');
      unread = 'token_input';
      continue;
    }
    const reason = readField(format.path, json, field.name, value, groups);
    if (reason) return fail(reason);
  }
  // Text the provider keeps from an earlier turn is not in this body, so it cannot be checked.
  if (format.path === '/v1/responses/compact' && json['previous_response_id'] != null) {
    if (!allowUnreadable) return fail('previous_response_id');
    unread = 'previous_response_id';
  }
  return { groups, json, ...(unread ? { unread } : {}) };
}

/** Adds the text of one JSON field to `groups`, or says why it cannot be read. */
function readField(path: string, json: Obj, name: string, value: unknown, groups: TextGroup[]): UnreadableReason | undefined {
  if (path === '/v1/responses/compact' && name === 'input' && Array.isArray(value)) {
    const { slots, unknown } = collectResponsesText(value);
    if (unknown !== undefined) return 'field_unreadable';
    groups.push(...slots.map((s) => [s]));
    return undefined;
  }
  if (typeof value === 'string') {
    groups.push([slot(json, name)]);
    return undefined;
  }
  const list = name === 'documents' || name === 'prompt' || (name === 'input' && (path === '/v1/embeddings' || path === '/v1/moderations'));
  if (!list || !Array.isArray(value)) return 'field_unreadable';
  for (let i = 0; i < value.length; i++) {
    const item: unknown = value[i];
    if (typeof item === 'string') {
      groups.push([slot(value, i)]);
    } else if (name === 'documents' && isObject(item) && typeof item['text'] === 'string' && Object.keys(item).length === 1) {
      groups.push([slot(item, 'text')]);
    } else if (path === '/v1/moderations' && isObject(item) && item['type'] === 'text' && typeof item['text'] === 'string') {
      groups.push([slot(item, 'text')]);
    } else if (!(path === '/v1/moderations' && isObject(item) && item['type'] === 'image_url')) {
      return 'field_unreadable';
    }
  }
  return undefined;
}

async function readMultipart(format: ForwardedFormat, contentType: string, body: Buffer): Promise<ReadRequest> {
  let parsed: FormData;
  try {
    parsed = await new Response(new Uint8Array(body), { headers: { 'content-type': contentType } }).formData();
  } catch {
    return fail('body_invalid');
  }
  const entries: Array<{ name: string; value: string | Blob }> = [...parsed.entries()].map(([name, value]) => ({ name, value }));
  const names = new Set(format.request.flatMap((f) => [f.name, `${f.name}[]`]));
  const groups: TextGroup[] = [];
  for (const entry of entries) {
    if (!names.has(entry.name)) continue;
    if (typeof entry.value !== 'string') return fail('field_unreadable');
    groups.push([slot(entry as unknown as Obj, 'value')]);
  }
  if (format.request.some((f) => f.required && !entries.some((e) => e.name === f.name || e.name === `${f.name}[]`))) {
    return fail('field_unreadable');
  }
  return {
    groups,
    form: () => {
      const form = new FormData();
      for (const { name, value } of entries) {
        if (typeof value === 'string') form.append(name, value);
        else form.append(name, value, (value as File).name);
      }
      return form;
    },
  };
}

// ─── Answer ──────────────────────────────────────────────────────────────────

export type ReadResponse =
  | { unreadable: UnreadableReason }
  | { groups: TextGroup[]; serialize: () => Buffer };

/** The kind of answer body a content type carries for a format, or undefined when it cannot be read. */
export function responseKind(format: ForwardedFormat, contentType: string): 'json' | 'sse' | 'text' | undefined {
  const type = contentType.split(';')[0]!.trim().toLowerCase();
  const transcript = format.path.startsWith('/v1/audio/');
  if (/^application\/([\w.+-]+\+)?json$/.test(type)) return 'json';
  if (type === 'text/event-stream') return transcript || format.path === '/v1/completions' ? 'sse' : undefined;
  if (transcript && (type.startsWith('text/') || type === 'application/x-subrip')) return 'text';
  return undefined;
}

/** The text of a complete (not streamed) answer. `redacting` also drops `logprobs`, which repeats the text piece by piece. */
export function readResponse(format: ForwardedFormat, kind: 'json' | 'text', body: Buffer, redacting: boolean): ReadResponse {
  if (kind === 'text') return readPlainTranscript(body);
  let json: unknown;
  try { json = JSON.parse(body.toString('utf8')); } catch { return fail('response_invalid'); }
  if (!isObject(json)) return fail('response_invalid');
  const groups: TextGroup[] = [];
  let changed = false;
  const dropLogprobs = (holder: Obj): void => {
    if (redacting && holder['logprobs'] != null) { holder['logprobs'] = null; changed = true; }
  };
  const list = (key: string): Obj[] | undefined => {
    const value = json[key];
    if (value === undefined || value === null) return [];
    return Array.isArray(value) && value.every(isObject) ? value : undefined;
  };
  const strings = (items: Obj[], key: string): TextGroup | undefined => {
    const out: TextGroup = [];
    for (const item of items) {
      if (item[key] === undefined || item[key] === null) continue;
      if (typeof item[key] !== 'string') return undefined;
      out.push(slot(item, key));
    }
    return out;
  };

  switch (format.path) {
    case '/v1/completions': {
      const choices = list('choices');
      if (!choices || choices.some((c) => typeof c['text'] !== 'string')) return fail('response_invalid');
      for (const choice of choices) { groups.push([slot(choice, 'text')]); dropLogprobs(choice); }
      break;
    }
    case '/v1/rerank': {
      for (const key of ['results', 'data']) {
        const items = list(key);
        if (!items) return fail('response_invalid');
        for (const item of items) {
          const doc = item['document'];
          if (doc === undefined || doc === null) continue;
          if (typeof doc === 'string') groups.push([slot(item, 'document')]);
          else if (isObject(doc) && typeof doc['text'] === 'string') groups.push([slot(doc, 'text')]);
          else return fail('response_invalid');
        }
      }
      break;
    }
    case '/v1/responses/compact': {
      if (!Array.isArray(json['output'])) return fail('response_invalid');
      const { slots, unknown } = collectResponsesText(json['output']);
      if (unknown !== undefined) return fail('response_invalid');
      groups.push(...slots.map((s) => [s]));
      break;
    }
    case '/v1/images/generations':
    case '/v1/images/edits': {
      const data = list('data');
      const prompts = data && strings(data, 'revised_prompt');
      if (!prompts) return fail('response_invalid');
      groups.push(...prompts.map((s) => [s]));
      break;
    }
    default: {
      // Transcripts: the full text, the segments and the words say the same thing, each is redacted.
      const segments = list('segments');
      const words = list('words');
      const segmentTexts = segments && strings(segments, 'text');
      const wordTexts = words && strings(words, 'word');
      if (typeof json['text'] !== 'string' || !segmentTexts || !wordTexts) return fail('response_invalid');
      groups.push([slot(json, 'text')], segmentTexts, wordTexts);
      dropLogprobs(json);
      segments.forEach(dropLogprobs);
    }
  }
  return {
    groups,
    serialize: () => {
      const before = JSON.stringify(JSON.parse(body.toString('utf8')));
      const after = JSON.stringify(json);
      // Nothing changed: the provider's own bytes.
      return !changed && before === after ? body : Buffer.from(after);
    },
  };
}

const TIMING = /^\s*[\d:.,]+\s+-->\s+[\d:.,]+/;

/**
 * A plain text, srt or vtt transcript. In subtitles every line that is not structure (blank,
 * `WEBVTT`, cue number, timing) is text, and the lines are read together.
 */
function readPlainTranscript(body: Buffer): ReadResponse {
  const raw = body.toString('utf8');
  const lines = raw.split('\n');
  const subtitles = raw.startsWith('WEBVTT') || lines.some((l) => TIMING.test(l));
  if (!subtitles) {
    const holder = { text: raw };
    return { groups: [[slot(holder, 'text')]], serialize: () => (holder.text === raw ? body : Buffer.from(holder.text)) };
  }
  const out = lines.map((l) => l);
  const cues: TextGroup = [];
  lines.forEach((line, i) => {
    const bare = line.replace(/\r$/, '');
    const cueNumber = /^\d+$/.test(bare) && TIMING.test(lines[i + 1] ?? '');
    if (bare.trim() === '' || bare.trim() === 'WEBVTT' || cueNumber || TIMING.test(bare)) return;
    const end = line.length - bare.length ? '\r' : '';
    cues.push({ get: () => out[i]!.replace(/\r$/, ''), set: (v) => { out[i] = (v === '' ? ' ' : v) + end; } });
  });
  return { groups: [cues], serialize: () => { const text = out.join('\n'); return text === raw ? body : Buffer.from(text); } };
}

// ─── Streamed answer ─────────────────────────────────────────────────────────

export interface SseReader {
  /** Feeds decoded text and returns what may be sent on, redacted. */
  push(text: string): string;
  /** Closes the stream: the last events and what the redaction was still holding. */
  end(): string;
  /** The text of the answer as sent on, for the response rules. */
  text(): string;
  readonly found: ReadonlySet<string>;
  /** An event that cannot be read was met: it and everything after it is dropped. */
  readonly unreadable: boolean;
}

/** Server-sent events of completions and transcriptions. Without redaction every event passes byte for byte. */
export function sseReader(format: ForwardedFormat, pii: EffectivePii | undefined): SseReader {
  const completions = format.path === '/v1/completions';
  const scrubbers = new Map<number, StreamingScrubber>();
  const texts = new Map<string, string>();
  const found = new Set<string>();
  let buffer = '';
  let unreadable = false;
  let last: Obj | undefined;

  const scrubber = (index: number): StreamingScrubber => {
    let s = scrubbers.get(index);
    if (!s) scrubbers.set(index, (s = new StreamingScrubber(pii!)));
    return s;
  };
  const keep = (key: string, value: string): void => { texts.set(key, (texts.get(key) ?? '') + value); };
  /** Segments are fragments of one text: with redaction on they wait for the last one and are read together. */
  const segments: Array<{ json: Obj; event: () => string }> = [];
  const keepSegment = (value: string): void => {
    texts.set('segments', joinFragments([texts.get('segments') ?? '', value]));
  };
  const event = (data: unknown): string => `data: ${JSON.stringify(data)}\n\n`;
  const whole = (value: string): string => {
    if (!pii) return value;
    const holder = { value };
    redactGroups([[slot(holder, 'value')]], pii).found.forEach((e) => found.add(e));
    return holder.value;
  };

  /** What the redaction still holds back: one more event per choice, then the segments. */
  const tail = (): string => {
    let out = '';
    for (const [index, s] of scrubbers) {
      const rest = s.flush();
      s.found.forEach((e) => found.add(e));
      scrubbers.delete(index);
      if (!rest) continue;
      keep(String(index), rest);
      out += event(completions
        ? { ...last, choices: [{ index, text: rest, finish_reason: null }] }
        : { type: 'transcript.text.delta', delta: rest });
    }
    redactGroups([segments.map(({ json }) => slot(json, 'text'))], pii ?? {}).found.forEach((e) => found.add(e));
    for (const { json, event: send } of segments.splice(0)) {
      keepSegment(json['text'] as string);
      out += send();
    }
    return out;
  };

  const block = (raw: string): string => {
    const lines = raw.split('\n');
    const data = lines.filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!lines.some((l) => l.startsWith('data:'))) {
      // Comments and `event:` or `id:` lines on their own carry no answer text.
      return `${raw}\n\n`;
    }
    if (data.trim() === '[DONE]') return tail() + `${raw}\n\n`;
    let json: unknown;
    try { json = JSON.parse(data); } catch { unreadable = true; return ''; }
    if (!isObject(json)) { unreadable = true; return ''; }
    const others = lines.filter((l) => !l.startsWith('data:'));
    const rebuilt = (): string => [...others, `data: ${JSON.stringify(json)}`].join('\n') + '\n\n';

    const type = json['type'];
    // The one field where an event of this kind carries answer text.
    const holder = completions ? 'choices'
      : type === 'transcript.text.delta' ? 'delta'
      : type === 'transcript.text.done' || type === 'transcript.text.segment' ? 'text'
      : undefined;
    const carried = ['choices', 'delta', 'text'].filter((key) => json[key] != null);
    // A provider error is not an answer of the model: it passes as it is, unless it also carries text.
    // `"error": null`, which some servers write on every event, is not an error.
    if (json['error'] != null && carried.length === 0) return `${raw}\n\n`;
    // Text anywhere else would go out unread.
    if (carried.some((key) => key !== holder)) { unreadable = true; return ''; }

    if (completions) {
      const choices = json['choices'] ?? [];
      if (!Array.isArray(choices) || !choices.every(isObject)) { unreadable = true; return ''; }
      last = json;
      for (const choice of choices) {
        const index = typeof choice['index'] === 'number' ? choice['index'] : 0;
        const text = choice['text'];
        if (text !== undefined && text !== null && typeof text !== 'string') { unreadable = true; return ''; }
        // The chat shape is not the shape of this path.
        if (choice['delta'] != null || choice['message'] != null) { unreadable = true; return ''; }
        if (!pii) { keep(String(index), text ?? ''); continue; }
        let out = scrubber(index).push(text ?? '');
        if (choice['finish_reason']) {
          const s = scrubber(index);
          out += s.flush();
          s.found.forEach((e) => found.add(e));
          scrubbers.delete(index);
        }
        choice['text'] = out;
        if (choice['logprobs'] != null) choice['logprobs'] = null;
        keep(String(index), out);
      }
      return pii ? rebuilt() : `${raw}\n\n`;
    }

    if (type === 'transcript.text.delta' && typeof json['delta'] === 'string') {
      const out = pii ? scrubber(0).push(json['delta']) : json['delta'];
      keep('0', out);
      if (!pii) return `${raw}\n\n`;
      json['delta'] = out;
      delete json['logprobs'];
      return rebuilt();
    }
    if (type === 'transcript.text.segment' && typeof json['text'] === 'string') {
      if (!pii) { keepSegment(json['text']); return `${raw}\n\n`; }
      delete json['logprobs'];
      segments.push({ json, event: rebuilt });
      return '';
    }
    if (type === 'transcript.text.done' && typeof json['text'] === 'string') {
      const held = tail();
      const out = whole(json['text']);
      texts.set('done', out);
      if (!pii) return `${raw}\n\n`;
      json['text'] = out;
      delete json['logprobs'];
      return held + rebuilt();
    }
    unreadable = true;
    return '';
  };

  const drain = (): string => {
    let out = '';
    let match: RegExpExecArray | null;
    while (!unreadable && (match = /\r?\n\r?\n/.exec(buffer))) {
      const raw = buffer.slice(0, match.index).replace(/\r\n/g, '\n');
      buffer = buffer.slice(match.index + match[0].length);
      if (raw !== '') out += block(raw);
    }
    return out;
  };

  return {
    push(text) { buffer += text; return drain(); },
    end() {
      let out = drain();
      if (!unreadable && buffer.trim() !== '') out += block(buffer.replace(/\r\n/g, '\n').replace(/\n+$/, ''));
      buffer = '';
      // Also after an unreadable event: what was read and redacted may still be sent.
      return out + tail();
    },
    text: () => [...texts.values()].join('\n'),
    found,
    get unreadable() { return unreadable; },
  };
}
