/**
 * Removes secrets from provider error text before it is stored (usage `errorMessage`) or logged.
 * The provider may echo the key it received verbatim, so the model's own key is masked first,
 * then well-known token shapes. One place for all error-text sinks (ARCHITECTURE principle 7).
 */
const KEY_SHAPES = /\b(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|\bBearer\s+[A-Za-z0-9._~+/=-]{8,}|\bAIza[A-Za-z0-9_-]{20,}/g;

export function redactSecrets(text: string, secrets: Array<string | undefined> = []): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[redacted]');
  }
  return out.replace(KEY_SHAPES, '[redacted]');
}

/**
 * Masks secrets inside a thrown error itself (message, stack and nested string fields such as the
 * SDK's parsed `error` body), so every later sink that receives the raw object (lane `log.warn({ err })`,
 * pino's err serializer, attempt classification, the body replayed to the client) is already clean.
 * Mutates and returns the same error; idempotent.
 */
export function redactErrorInPlace<T>(err: T, secrets: Array<string | undefined> = []): T {
  const seen = new Set<object>();
  const walk = (o: object, depth: number): void => {
    if (seen.has(o) || depth > 4) return;
    seen.add(o);
    const rec = o as Record<string, unknown>;
    const keys = new Set([...Object.keys(rec), ...(o instanceof Error ? ['message', 'stack'] : [])]);
    for (const k of keys) {
      let v: unknown;
      try { v = rec[k]; } catch { continue; }
      if (typeof v === 'string') {
        const r = redactSecrets(v, secrets);
        if (r !== v) { try { rec[k] = r; } catch { /* read-only field */ } }
      } else if (v && typeof v === 'object') {
        walk(v, depth + 1);
      }
    }
  };
  if (err && typeof err === 'object') walk(err, 0);
  return err;
}
