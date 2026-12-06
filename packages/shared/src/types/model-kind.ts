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

/**
 * Kind of a model. Sources in order: catalog capabilities, provider metadata (`methods`, e.g. Gemini
 * `supportedGenerationMethods`), family rules on the id. No source: `unknown`.
 */
export function modelKind(m: { id: string; capabilities?: { embedding?: boolean; decision?: boolean } | null | undefined; methods?: string[] | undefined }): ModelKind {
  if (m.capabilities?.decision === true) return 'decision';
  if (m.capabilities?.embedding === true) return 'embedding';
  const methods = m.methods;
  if (methods?.length) {
    if (methods.includes('generateContent') || methods.includes('streamGenerateContent')) return 'chat';
    if (methods.some(x => /^embed/i.test(x))) return 'embedding';
    if (methods.some(x => /^predict/i.test(x))) return kindFromId(m.id) === 'video' ? 'video' : 'image';
    if (methods.includes('bidiGenerateContent')) return 'realtime';
  }
  return kindFromId(m.id) ?? 'unknown';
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
