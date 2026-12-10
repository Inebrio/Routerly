/**
 * What makes two copies of a client message the same message across requests. The routing tool-loop
 * key and the sent-prefix store of the optimizers both compare a request with an earlier one.
 *
 * Clients send the same text either as a string or as a single text block. Claude Code uses the block
 * while the message carries the moving `cache_control` marker and the string on the following
 * requests, so both forms must compare equal (ROUT-1052).
 */

type Obj = Record<string, unknown>

/** A text block that says nothing but its text. */
const isBareText = (b: unknown): b is { text: string } =>
  !!b && typeof b === 'object' && (b as Obj)['type'] === 'text' && typeof (b as Obj)['text'] === 'string'
  && Object.keys(b as Obj).length === 2

function fold(content: unknown): unknown {
  if (!Array.isArray(content)) return content
  if (content.length === 0) return ''
  return content.length === 1 && isBareText(content[0]) ? content[0].text : content
}

/**
 * A copy of `v` in which every `content` made of one bare text block is written as its string
 * (messages and tool results alike). For comparing only, never for what is sent upstream. Remove
 * `cache_control` markers first: a block that carries one is not bare.
 */
export function foldTextContent(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(foldTextContent)
  if (!v || typeof v !== 'object') return v
  const out: Obj = {}
  for (const [k, val] of Object.entries(v)) out[k] = k === 'content' ? fold(foldTextContent(val)) : foldTextContent(val)
  return out
}
