// ROUT-918 (ROUT-891), ROUT-919, ROUT-921: the sentence-case checker shared by the dashboard i18n test and the
// repository-wide test (test/sentence-case.test.ts). It is not imported by the app, so it stays out of the bundle.
// Only the first word of a sentence (or of a segment after . ! ? : ; ( ) | / → › – — · « » quotes or a line break)
// is capitalised. Proper names, brands, acronyms and official standard names are exempt through the allowlist,
// matched as whole words.
export const SENTENCE_CASE_ALLOWED = [
  'Routerly', 'Claude Code', 'Claude Desktop', 'Claude Pro', 'Claude', 'Codex', 'Cursor', 'Cline', 'Continue', 'Zed',
  'Anthropic', 'Ollama', 'Ollama Cloud', 'Gemini', 'Mistral', 'Google', 'Gmail', 'Azure', 'Amazon', 'Microsoft Teams', 'Microsoft Graph', 'Slack', 'Discord',
  'Twilio', 'Grafana Cloud', 'Prometheus', 'Datadog', 'MCP gateway', 'Windows', 'Alpine', 'Docker', 'ChatGPT Plus', 'ChatGPT Desktop',
  'Azure OpenAI Studio', 'LM Studio', 'Google Authenticator', 'Authy', 'AWS Simple Email Service',
  'Azure Communication Services', 'Teams Incoming Webhook', 'PagerDuty Events API', 'Streamable HTTP', 'Bearer',
  'Responses API', 'AI Act', 'Anna', 'Press Enter', 'press Enter', 'Premi Invio', 'premi Invio', 'Pro/Max',
  // Key names and product names that keep their capital in every language (ROUT-920).
  'Application Support', 'Enter', 'Teams', 'Studio', 'Streamable', 'Azure Communication', 'Azure AI Studio',
  'English', 'Italian', 'Spanish', 'French', 'German', 'Portuguese', 'Russian', 'Chinese', 'Japanese', 'Korean', 'Arabic',
  'Dutch', 'Polish', 'Turkish', 'Greek', 'Hindi', 'Swedish',
  // ROUT-921: official names of external standards, brands and HTTP header names
  'Model Context Protocol', 'Server-Sent Events', 'Cloudflare', 'Authorization', 'X-Routerly-Signature', 'Retry-After', 'GitHub Copilot', 'Copilot', 'Microsoft 365 Copilot', 'Google Workspace', 'Google Cloud',
  // ROUT-1285: the runtime the Claude Desktop bridge needs; a brand name in every language.
  'Node.js',
  // ROUT-626: sign-in systems and the protocol they speak.
  'Active Directory', 'Base DN', 'Bind DN', 'Windows',
  'Company SSO', 'Keycloak', 'Okta', 'Microsoft Entra ID', 'Microsoft Entra', 'Entra', 'Microsoft', 'Cognito', 'OpenID Connect',
  // ROUT-1075: the official names of the three protocol APIs, exempt only as this list (a lone «Messages» is checked).
  'Chat Completions, Messages, Responses', 'Chat Completions',
];
const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Boundaries are Latin letters and digits: an Arabic or Hebrew prefix (وLM Studio) still matches the whole name.
const wordRe = (p: string) => new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${escapeRe(p)}(?![\\p{Script=Latin}\\p{N}])`, 'gu');
export const SENTENCE_CASE_ALLOWED_RE = [...SENTENCE_CASE_ALLOWED].sort((a, b) => b.length - a.length).map(wordRe);
/** Brands that take a language suffix (Routerlyn, Codexin): the brand stays capital, the suffix is free. */
const BRAND_PREFIX_RE = /(?<![\p{Script=Latin}\p{N}])(Routerly|Codex|Zed|Docker)\p{L}*/gu;

/** Title Case words in a value: a word after the first of its segment, or a part after a hyphen, that starts with a
 *  capital followed by a lowercase letter and has no other capital. Acronyms and interior capitals (OpenAI) pass. */
/** `translated` (every locale but en and it): the word next to an exempt name may keep its capital, because the
 *  translation puts product words around the name («Azure Resurs», «Slack Bot API»); it lists the locale's own names. */
export function sentenceCaseViolations(value: string, translated?: string[]): string[] {
  let s = value
    .replace(/<code>[\s\S]*?<\/code>/g, ' ')
    .replace(/\{\{[^}]*\}\}/g, ' ')
    .replace(/\$\{[^}]*\}/g, ' ')
    .replace(/\$t\([^)]*\)/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/`[^`]*`/g, ' ');
  // An exempt name stands for one lower-case word: the word after it is not a sentence start.
  for (const re of [...SENTENCE_CASE_ALLOWED_RE, ...(translated ?? []).map(wordRe), BRAND_PREFIX_RE]) s = s.replace(re, translated ? ' ' : ' x ');
  const bad: string[] = [];
  // sentence ends of other scripts too: devanagari । ॥, arabic ۔ ؟ ؛, full-width 。！？：；（）
  for (const segment of s.split(/[.!?:;()|/→›—–·«»"“”\n।॥۔؟؛。！？：；（）]/)) {
    let first = true;
    for (const word of segment.split(/\s+/).filter(w => /\p{L}/u.test(w))) {
      word.split('-').forEach((part, j) => {
        const leading = first && j === 0; // the first word of a segment may be capitalised; a later part never
        if (!leading && /^\p{Lu}\p{Ll}/u.test(part) && !/\p{Lu}/u.test(part.slice(1))) bad.push(word);
      });
      first = false;
    }
  }
  return bad;
}
