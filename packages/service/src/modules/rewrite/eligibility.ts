import type { RewriteSkipReason } from '@routerly/shared'

const QUOTED = /["“«][^"”»\n]{40,}["”»]/
const BLOCKQUOTE = /^\s*>\s?\S/m

/**
 * Why this answer text must not be rewritten, or undefined when it is plain prose.
 * Code, literal quotes and JSON are exact by nature: a paraphrase would change them.
 */
export function textSkipReason(text: string, request?: object): RewriteSkipReason | undefined {
  if (!text.trim()) return 'empty'
  const format = ((request as { response_format?: { type?: string } } | undefined)?.response_format)?.type
  if (format === 'json_object' || format === 'json_schema') return 'structured-output'
  const t = text.trim()
  if (t.startsWith('{') || t.startsWith('[')) {
    try { JSON.parse(t); return 'structured-output' } catch { /* prose that starts with a bracket */ }
  }
  if (t.includes('`') || /^\s*~~~/m.test(t)) return 'code'
  if (BLOCKQUOTE.test(t) || QUOTED.test(t)) return 'quotes'
  return undefined
}

const NEGATION = /\b(?:not|no|never|none|nobody|nothing|neither|nor|cannot|n't|non|mai|né|senza|nessun[oa]?|niente|nulla|nemmeno|neanche)\b|n['’]t\b/gi
const NUMBER = /\d+(?:[.,:/-]\d+)*/g
const URL_OR_EMAIL = /(?:https?:\/\/|www\.)[^\s<>"')\]]*[^\s<>"')\].,;:!?]|[\w.+-]+@[\w-]+\.[\w-]+(?:\.[\w-]+)*/gi
const PLACEHOLDER = /\[[A-Z][A-Z_]*_\d+\]/g
// A capitalised word in the middle of a sentence: a name. Sentence starts are ignored.
const NAME = /(?<=[a-zà-ÿ0-9,;:] )[A-ZÀ-Þ][\p{L}'’-]{2,}/gu

// Markdown structure a rewrite of prose must not add: headings, bold/underline emphasis, list items.
const MARKUP = /^\s{0,3}#{1,6}\s|\*\*|__|^\s*(?:[-*+]|\d+[.)])\s/gm

const matches = (re: RegExp, s: string): string[] => s.match(re) ?? []
const count = (re: RegExp, s: string): number => matches(re, s).length

/**
 * Deterministic check that the rewrite kept what must not move: numbers and dates, URLs and
 * e-mails, PII placeholders, names, the number of negations, and no added markdown
 * (headings, bold, list items). Returns the lost categories
 * (empty = ok). Case and punctuation around a value may change; the value itself may not.
 */
export function lostProtectedValues(original: string, rewritten: string): string[] {
  const lost: string[] = []
  const missing = (re: RegExp): boolean => {
    const have = new Set(matches(re, rewritten).map((v) => v.toLowerCase()))
    return matches(re, original).some((v) => !have.has(v.toLowerCase()))
  }
  if (missing(NUMBER)) lost.push('numbers')
  if (missing(URL_OR_EMAIL)) lost.push('urls')
  if (missing(PLACEHOLDER)) lost.push('placeholders')
  // A name may move to the start of a sentence (where NAME does not look): it only has to appear.
  const lower = rewritten.toLowerCase()
  if (matches(NAME, original).some((n) => !lower.includes(n.toLowerCase()))) lost.push('names')
  if (count(NEGATION, rewritten) < count(NEGATION, original)) lost.push('negations')
  if (count(MARKUP, rewritten) > count(MARKUP, original)) lost.push('formatting')
  return lost
}
