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
