/**
 * OAuth token inputs (anthropic-oauth, openai-oauth) are one opaque string. The ends are trimmed
 * on save. Whitespace inside the token is refused, never removed silently: a token with a space
 * in it was pasted wrong and would only fail later as a 401 (ROUT-935).
 */
export function oauthTokenHasInnerWhitespace(value: string): boolean {
  return /\s/.test(value.trim());
}
