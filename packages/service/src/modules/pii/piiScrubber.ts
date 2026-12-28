import type { PiiEntity, PiiPolicy } from '@routerly/shared';

/** Detector for one PII entity type (#76). */
interface Detector {
  entity: PiiEntity;
  re: RegExp;
  placeholder: string;
}

const ALL_ENTITIES: PiiEntity[] = ['EMAIL', 'PHONE', 'CREDIT_CARD', 'SSN', 'IBAN'];

// Order matters: more specific / longer patterns first so that, e.g., a
// credit-card number is not partially eaten by the phone matcher.
const DETECTORS: Detector[] = [
  { entity: 'CREDIT_CARD', re: /\b\d{4}[\s-]?\d{4}[\s-]?\d{4}[\s-]?\d{4}\b/g, placeholder: '[CREDIT_CARD]' },
  { entity: 'IBAN', re: /\b[A-Z]{2}\d{2}[\sA-Z0-9]{11,30}\b/g, placeholder: '[IBAN]' },
  { entity: 'EMAIL', re: /\b[\w.+-]+@[\w-]+\.[a-z]{2,}\b/gi, placeholder: '[EMAIL]' },
  { entity: 'SSN', re: /\b\d{3}-\d{2}-\d{4}\b/g, placeholder: '[SSN]' },
  // Two alternatives: international (+CC then 2-4 digit groups, captures the "+1 (" prefix
  // a leading \b would miss) | bare US-style 3-3-4. Lookbehind/ahead keep it from
  // eating digits inside longer alphanumeric tokens (e.g. IBANs).
  { entity: 'PHONE', re: /(?<![\w])\+\d{1,3}[\s.-]?\(?\d{2,4}\)?(?:[\s.-]?\d{2,4}){2,4}|(?<![\w+])\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}(?![\w])/g, placeholder: '[PHONE_NUMBER]' },
];

/**
 * Effective PII config derived from merging one or more policies for a direction.
 * Passed to scrubText / scrubMessages / StreamingScrubber instead of the raw PiiConfig.
 */
export interface EffectivePii {
  entities?: PiiEntity[];
  customPatterns?: string[];
  outputBufferSize?: number;
}

/**
 * Merges enabled policies for the given direction into a flat EffectivePii.
 * A policy is included when enabled!==false AND target matches direction:
 *   input  => target 'request' or 'both'
 *   output => target 'response' or 'both'
 * outputBufferSize = max across matched policies (default 30 when none specify).
 */
/**
 * The policies `mergePolicies` will actually merge for this direction. The trace
 * reports "2 of 5 policies active", which is only meaningful if it counts them
 * by the same rule the scrubber uses.
 */
export function activePolicies(
  policies: PiiPolicy[],
  direction: 'input' | 'output',
  mode: 'redact' | 'reversible' = 'redact',
): PiiPolicy[] {
  return policies.filter((p) => {
    if (p.enabled === false) return false;
    if ((p.mode ?? 'redact') !== mode) return false;
    // A reversible policy masks the request and restores the answer: it has no
    // output-side redaction (that would erase what the restore gives back).
    if (mode === 'reversible') return direction === 'input' && (p.target === 'request' || p.target === 'both');
    return direction === 'input'
      ? (p.target === 'request' || p.target === 'both')
      : (p.target === 'response' || p.target === 'both');
  });
}

export function mergePolicies(policies: PiiPolicy[], direction: 'input' | 'output', mode: 'redact' | 'reversible' = 'redact'): EffectivePii {
  const entitySet = new Set<PiiEntity>();
  const patternSet = new Set<string>();
  let bufferSize: number | undefined;

  for (const p of activePolicies(policies, direction, mode)) {
    for (const e of (p.entities ?? ALL_ENTITIES)) entitySet.add(e);
    for (const pat of (p.customPatterns ?? [])) patternSet.add(pat);
    if (p.outputBufferSize !== undefined) {
      bufferSize = bufferSize === undefined ? p.outputBufferSize : Math.max(bufferSize, p.outputBufferSize);
    }
  }

  const result: EffectivePii = {
    entities: [...entitySet],
    customPatterns: [...patternSet],
  };
  if (bufferSize !== undefined) result.outputBufferSize = bufferSize;
  return result;
}

/**
 * Replaces PII entities in `text` with typed placeholders (#76).
 *
 * @param entities Entity types to scrub (e.g. ['EMAIL','PHONE']).
 * @returns the scrubbed text, the distinct entity types found, and how many
 *          occurrences each type accounted for (the trace reports both: "EMAIL"
 *          alone does not say whether one address or forty were redacted).
 */
export function scrubPii(
  text: string,
  entities: string[],
  customPatterns?: string[],
  /** Reversible mode: returns the placeholder for a matched value (and remembers it). */
  tokenFor?: (label: string, value: string) => string,
): { text: string; found: string[]; counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  let result = text;
  for (const { name, re, placeholder } of matchers(entities, customPatterns)) {
    result = result.replace(re, (m) => {
      counts[name] = (counts[name] ?? 0) + 1;
      return tokenFor ? tokenFor(placeholder.slice(1, -1), m) : placeholder;
    });
  }
  return { text: result, found: Object.keys(counts), counts };
}

/** What to look for, in order: the active entities, then the custom patterns that compile. */
function matchers(entities: readonly string[], customPatterns?: readonly string[]): Array<{ name: string; re: RegExp; placeholder: string }> {
  return [
    ...DETECTORS.filter((d) => entities.includes(d.entity)).map((d) => ({ name: d.entity as string, re: d.re, placeholder: d.placeholder })),
    ...compile(customPatterns).map((re) => ({ name: 'CUSTOM', re, placeholder: '[REDACTED]' })),
  ];
}

/** Custom patterns as regexes; an invalid one is skipped. */
function compile(patterns: readonly string[] = []): RegExp[] {
  return patterns.flatMap((p) => {
    try { return [new RegExp(p, 'gi')]; } catch { return []; }
  });
}

/**
 * Fragments of one text (words, segments, subtitle lines) as a reader sees them: one plain space
 * between two pieces, whatever blank they start or end with, and no trace of the empty ones.
 */
export function joinFragments(fragments: readonly string[]): string {
  return fragments.length === 1 ? fragments[0]! : fragments.map((f) => f.trim()).filter((f) => f !== '').join(' ');
}

/**
 * Redacts a text cut into fragments, each staying in its place. Every detector and custom pattern
 * reads the fragments joined (see `joinFragments`), so a value split over them is found: its
 * placeholder goes where the value starts, the rest of it is removed from the following fragments.
 */
export function scrubFragments(
  fragments: readonly string[],
  effective: EffectivePii,
): { fragments: string[]; found: string[]; counts: Record<string, number> } {
  if (fragments.length === 1) {
    const { text, found, counts } = scrubText(fragments[0]!, effective);
    return { fragments: [text], found, counts };
  }
  const counts: Record<string, number> = {};
  const out = [...fragments];
  for (const { name, re, placeholder } of matchers(effective.entities ?? ALL_ENTITIES, effective.customPatterns)) {
    // Where each non-blank fragment sits in the joined text. Rebuilt per pattern: the previous one may have cut text.
    let at = 0;
    const pieces = out.flatMap((text, index) => {
      const core = text.trim();
      if (core === '') return [];
      const start = at;
      at += core.length + 1;
      return [{ index, start, end: start + core.length, lead: text.indexOf(core) }];
    });
    // From the last match to the first, so that the positions still to use do not move.
    for (const match of [...joinFragments(out).matchAll(re)].reverse()) {
      const from = match.index;
      const to = from + match[0].length;
      const touched = pieces.filter((p) => from < p.end && to > p.start);
      if (touched.length === 0) continue; // only the space between two fragments
      counts[name] = (counts[name] ?? 0) + 1;
      touched.forEach((p, i) => {
        const text = out[p.index]!;
        const shift = p.lead - p.start;
        out[p.index] = text.slice(0, Math.max(from, p.start) + shift) + (i === 0 ? placeholder : '') + text.slice(Math.min(to, p.end) + shift);
      });
    }
  }
  return { fragments: out, found: Object.keys(counts), counts };
}

/** The request-side policies of a router as the judges need them: redact and reversible alike (RLY-643). */
export function judgeLayers(policies: PiiPolicy[] | undefined): EffectivePii[] {
  return [mergePolicies(policies ?? [], 'input'), mergePolicies(policies ?? [], 'input', 'reversible')]
    .filter((p) => !!(p.entities?.length || p.customPatterns?.length));
}

/**
 * Masks the texts a judge is about to read with every layer of policies that applied to the request. The
 * request redaction reads only string contents of `messages`: system prompts, tool results and content
 * blocks reach a judge masked through here. Stateless: neither the request nor its placeholders change.
 */
export function maskForJudge<T extends { text: string }>(segments: readonly T[], layers: readonly EffectivePii[] | undefined): T[] {
  const entities = [...new Set((layers ?? []).flatMap((l) => l.entities ?? []))];
  const patterns = [...new Set((layers ?? []).flatMap((l) => l.customPatterns ?? []))];
  if (!entities.length && !patterns.length) return [...segments];
  return segments.map((s) => ({ ...s, text: scrubPii(s.text, entities, patterns).text }));
}

/**
 * Scrubs PII from a single string using the effective config (output direction).
 */
export function scrubText(text: string, effective: EffectivePii): { text: string; found: string[]; counts: Record<string, number> } {
  const entities = effective.entities !== undefined ? effective.entities : ALL_ENTITIES;
  const patterns = effective.customPatterns ?? [];
  return scrubPii(text, entities, patterns);
}

/**
 * Streaming PII scrubber using suffix buffering.
 *
 * Holds back the last N chars of accumulated text so that patterns split
 * across chunk boundaries are caught. Call push() per chunk, flush() at
 * stream end. N=30 covers most emails, phone numbers, and short IBANs.
 */
/** Sums per-entity occurrence counts into an accumulator. */
function addCounts(into: Record<string, number>, from: Record<string, number>): void {
  for (const [entity, n] of Object.entries(from)) into[entity] = (into[entity] ?? 0) + n;
}

export class StreamingScrubber {
  private buffer = '';
  private readonly n: number;
  private readonly effective: EffectivePii;
  private readonly custom: RegExp[];
  /** Distinct entity types redacted across all chunks — for the response trace (#76). */
  readonly found = new Set<string>();
  /** Occurrences per entity type across all chunks. */
  readonly counts: Record<string, number> = {};

  constructor(effective: EffectivePii) {
    this.n = effective.outputBufferSize ?? 30;
    this.effective = effective;
    this.custom = compile(effective.customPatterns);
  }

  /** Push a new text chunk. Returns the portion safe to emit (scrubbed). */
  push(text: string): string {
    this.buffer += text;
    if (this.buffer.length <= this.n) return '';
    const cut = this.cutPoint();
    if (cut <= 0) return '';
    const safe = this.buffer.slice(0, cut);
    this.buffer = this.buffer.slice(cut);
    const { text: scrubbed, found, counts } = scrubText(safe, this.effective);
    found.forEach((e) => this.found.add(e));
    addCounts(this.counts, counts);
    return scrubbed;
  }

  /** How much of the buffer can go out without splitting something still to be recognised. */
  private cutPoint(): number {
    // Nothing tells from a few words that a custom pattern has started, so with one the last N
    // characters really stay; the entities are told by their tokens, below.
    let limit = this.custom.length > 0 ? this.buffer.length - this.n : this.buffer.length;
    for (;;) {
      // Cut at last whitespace so PII tokens (emails, phone numbers) are never split mid-token.
      const lastSpace = Math.max(...[' ', '\n', '\t'].map((c) => this.buffer.lastIndexOf(c, limit - 1)));
      if (lastSpace <= 0) return 0;
      // Entities written with spaces (phone "+39 333 1234567", card, IBAN) span several
      // tokens: keep the trailing digit-bearing short tokens buffered until the entity ends.
      let cut = lastSpace + 1;
      for (;;) {
        const m = /(\S+)\s+$/.exec(this.buffer.slice(0, cut));
        if (!m || !/\d/.test(m[1]!) || m[1]!.length > 12) break;
        cut -= m[0].length;
      }
      // A custom match across the cut stays whole: cut again before it.
      const across = this.custom.flatMap((re) => [...this.buffer.matchAll(re)])
        .filter((m) => m.index < cut && m.index + m[0].length > cut);
      if (cut <= 0 || across.length === 0) return cut;
      limit = Math.min(...across.map((m) => m.index));
    }
  }

  /** Call at stream end. Scrubs and returns the remaining buffer. */
  flush(): string {
    const { text: result, found, counts } = scrubText(this.buffer, this.effective);
    found.forEach((e) => this.found.add(e));
    addCounts(this.counts, counts);
    this.buffer = '';
    return result;
  }
}

/**
 * Applies PII scrubbing to every message's string content (#76).
 * Array (multimodal) message content is left untouched.
 *
 * @returns the scrubbed messages array, the distinct entity types redacted
 *          across all messages, their occurrence counts, and how many message
 *          contents were actually scanned (multimodal ones are skipped, and a
 *          trace that says "0 entities" should say what it looked at).
 */
export function scrubMessages(
  messages: unknown[],
  effective: EffectivePii,
): { messages: unknown[]; redacted: string[]; counts: Record<string, number>; scanned: number } {
  const entities = effective.entities !== undefined ? effective.entities : ALL_ENTITIES;
  const patterns = effective.customPatterns ?? [];
  const redacted = new Set<string>();
  const totals: Record<string, number> = {};
  let scanned = 0;

  const scrubbed = messages.map((message) => {
    if (!message || typeof message !== 'object') return message;
    const content = (message as { content?: unknown }).content;
    if (typeof content !== 'string') return message;

    scanned += 1;
    const { text, found, counts } = scrubPii(content, entities, patterns);
    if (found.length === 0) return message;
    found.forEach((entity) => redacted.add(entity));
    addCounts(totals, counts);
    return { ...(message as object), content: text };
  });

  return { messages: scrubbed, redacted: [...redacted], counts: totals, scanned };
}
