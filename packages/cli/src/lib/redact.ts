/** Router/API/MCP tokens: `sk-rt-`, `sk-rt-api-`, `sk-rt-mcp-` + hex body. */
const ROUTERLY_TOKEN = /sk-rt-(?:[a-z]+-)?[0-9a-f]{16,}/g;

/**
 * Single redaction point for text the CLI prints that may carry secrets.
 * Masks every Routerly token by shape, plus the exact `extra` values (any
 * format, e.g. a free-form `--token`) so nothing leaks even partially.
 */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text.replace(ROUTERLY_TOKEN, (m) => `${m.slice(0, m.lastIndexOf('-') + 1)}***`);
  for (const secret of extra) {
    if (secret.length > 0) out = out.split(secret).join('***');
  }
  return out;
}
