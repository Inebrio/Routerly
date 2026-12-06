// What a model is for. One definition for the sync, the model test and every surface (ROUT-862).
// Usable kinds are the ones the gateway can serve; the others are listed by providers but no router can use them.

export const MODEL_KINDS = [
  'chat', 'embedding', 'decision', 'unknown',
  'realtime', 'audio', 'speech', 'transcription', 'image', 'video', 'moderation', 'responses_only',
] as const;
export type ModelKind = (typeof MODEL_KINDS)[number];

const USABLE: readonly ModelKind[] = ['chat', 'embedding', 'decision', 'unknown'];

/** True when the gateway can serve the kind. `unknown` (no source says otherwise) is treated as chat. */
export const isUsableKind = (k: ModelKind): boolean => USABLE.includes(k);

const CHAT_FAMILY = /^(gpt-|chatgpt-|o\d(-|$)|claude-|gemini-|gemma-|mistral|ministral|magistral|codestral|pixtral|open-mistral|llama|meta-llama|qwen|deepseek|grok-|command|phi-|minimax-m)/;

/**
 * Kind from the model id alone. The OpenAI API does not expose the type, so family rules are the only source;
 * each rule matches a real upstream error (see the ROUT-862 probe). Returns undefined when no rule applies.
 */
export function kindFromId(id: string): ModelKind | undefined {
  const s = id.toLowerCase().replace(/^models\//, '');
  if (/embedding|embed-/.test(s)) return 'embedding';
  if (/realtime|(^|[-/])live([-/]|$)/.test(s)) return 'realtime';
  if (/(^|[-/])(chatgpt-)?image|dall-e|imagen/.test(s)) return 'image';
  if (/(^|[-/])tts([-/]|$)|^tts-/.test(s)) return 'speech';
  if (/transcribe|whisper/.test(s)) return 'transcription';
  if (/moderation/.test(s)) return 'moderation';
  if (/(^|[-/])audio([-/]|$)/.test(s)) return 'audio';
  if (/^sora|(^|[-/])veo/.test(s)) return 'video';
  if (/^(gpt-|o\d)/.test(s) && (/-pro(-\d{4}-\d{2}-\d{2})?$/.test(s) || /codex/.test(s))) return 'responses_only';
  if (/deep-research|computer-use/.test(s)) return 'responses_only';
  // Chat families whose ids carry no other kind marker (checked after every special rule above).
  if (CHAT_FAMILY.test(s)) return 'chat';
  return undefined;
}

type KindFlags = { embedding?: boolean | undefined; decision?: boolean | undefined };

/**
 * Kind of a model. Sources in order: catalog capabilities, provider metadata (`methods`, e.g. Gemini
 * `supportedGenerationMethods`), family rules on the id. No source: `unknown`. A declared `embedding: false`
 * is the operator's choice (ROUT-1106): no other source turns the model into an embedding model.
 */
export function modelKind(m: { id: string; capabilities?: KindFlags | null | undefined; methods?: string[] | undefined }): ModelKind {
  if (m.capabilities?.decision === true) return 'decision';
  if (m.capabilities?.embedding === true) return 'embedding';
  const k = kindFromSources(m.id, m.methods);
  return k === 'embedding' && m.capabilities?.embedding === false ? 'chat' : k;
}

function kindFromSources(id: string, methods: string[] | undefined): ModelKind {
  if (methods?.length) {
    if (methods.includes('generateContent') || methods.includes('streamGenerateContent')) return 'chat';
    if (methods.some(x => /^embed/i.test(x))) return 'embedding';
    if (methods.some(x => /^predict/i.test(x))) return kindFromId(id) === 'video' ? 'video' : 'image';
    if (methods.includes('bidiGenerateContent')) return 'realtime';
  }
  return kindFromId(id) ?? 'unknown';
}

/** Kinds an operator picks for a model (ROUT-1106). Stored as the `embedding`/`decision` capability flags, never as a field. */
export const SELECTABLE_KINDS = ['chat', 'embedding', 'decision'] as const;
export type SelectableKind = (typeof SELECTABLE_KINDS)[number];


/**
 * The kind a configured model is served as, the `kind` every surface answers (ROUT-1106): decision, embedding, or
 * chat for any other kind (routing treats `unknown` as chat; a kind no router serves is marked by the model status).
 */
export function servingKind(m: { id: string; capabilities?: KindFlags | null | undefined; methods?: string[] | undefined }): SelectableKind {
  const k = modelKind(m);
  return k === 'decision' || k === 'embedding' ? k : 'chat';
}

/** True when declared capabilities say the opposite of the kind (e.g. `kind: chat` with `embedding: true`). */
export function kindConflict(kind: SelectableKind, declared: KindFlags | null | undefined): boolean {
  if (!declared) return false;
  if (kind === 'chat') return declared.embedding === true || declared.decision === true;
  if (kind === 'embedding') return declared.embedding === false || declared.decision === true;
  return declared.embedding === true || declared.decision === false;
}

/**
 * Capabilities of a model after the operator picks its kind. Chat drops both flags, and declares
 * `embedding: false` when the id alone would read as embedding; embedding and decision set their flag and drop
 * the other. Undefined when nothing is left.
 */
export function capabilitiesForKind<C extends KindFlags>(caps: C | null | undefined, kind: SelectableKind, id: string): C | undefined {
  const { embedding: _e, decision: _d, ...rest } = caps ?? ({} as C);
  const out = (kind === 'embedding' ? { ...rest, embedding: true }
    : kind === 'decision' ? { ...rest, decision: true }
    : kindFromId(id) === 'embedding' ? { ...rest, embedding: false } : rest) as C;
  return Object.keys(out).length ? out : undefined;
}

/**
 * Stored capabilities of a new model: an embedding id with no declared `embedding` flag (and not a decision model)
 * is saved as embedding, so routing reads the flag. Used on create, catalog defaults and the startup migration.
 */
export function classifyById<C extends KindFlags>(caps: C | null | undefined, id: string): C | undefined {
  if (caps?.embedding !== undefined || caps?.decision === true || kindFromId(id) !== 'embedding') return caps ?? undefined;
  return { ...(caps ?? {}), embedding: true } as C;
}

/** Outcome of a model test: the machine code the surfaces translate. */
export const MODEL_TEST_CODES = [
  'model_not_offered', 'not_chat_model', 'requires_audio', 'unsupported_parameter', 'auth_failed',
  'rate_limited', 'unreachable', 'not_testable', 'upstream_error',
] as const;
export type ModelTestCode = (typeof MODEL_TEST_CODES)[number];

export interface ModelTestResult {
  ok: boolean;
  latencyMs: number;
  /** Absent when ok. `not_testable` is not an error: the kind has no test the gateway can run. */
  code?: ModelTestCode;
  kind?: ModelKind;
  /** The provider answered that this very model does not exist (404 naming the model): proof, unlike a generic 404. */
  missing?: true;
  /** Raw upstream text, secondary detail only. */
  detail?: string;
  /** Legacy field kept for older clients: same text as `detail`. */
  error?: string;
  /** auth_failed of an OAuth model: the name of the connection whose token was refused (ROUT-935). */
  connection?: string;
}
