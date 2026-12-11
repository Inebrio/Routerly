/** Routerly tokens: `sk-rt-` (router, generated or typed by hand: ROUT-1313), `sk-rt-api-`, `sk-rt-mcp-`, `sk-rt-mcpgw-`, `sk-rt-int-` + body. */
const ROUTERLY_TOKEN = /(sk-rt-(?:(?:mcpgw|mcp|api|int)-)?)[A-Za-z0-9_-]{16,}/g;

/**
 * Single redaction point for text the CLI prints that may carry secrets.
 * Masks every Routerly token by shape, plus the exact `extra` values (any
 * format, e.g. a free-form `--token`) so nothing leaks even partially.
 */
export function redactSecrets(text: string, extra: readonly string[] = []): string {
  let out = text.replace(ROUTERLY_TOKEN, '$1***');
  for (const secret of extra) {
    if (secret.length > 0) out = out.split(secret).join('***');
  }
  return out;
}
