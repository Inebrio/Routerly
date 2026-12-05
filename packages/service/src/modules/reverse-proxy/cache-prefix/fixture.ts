// Fixture of a multi-turn task with a tool loop, as a coding client sends it to /v1/messages.
// The transcript is fixed: each request of the task carries the history up to its step, and a
// cache_control breakpoint on the last block of the last message (the way coding clients mark it).
// It is written by hand in the shape of a real capture; no provider was called to produce it.

export const TASK_PROMPT = 'Find the parsing bug in src/parser.ts and fix it.'

const PARAGRAPH = 'You are a careful coding agent. Read before you edit, keep changes minimal, and explain each step. '
export const SYSTEM_TEXT = PARAGRAPH.repeat(20)

export const FILE_TEXT = Array.from({ length: 60 }, (_, i) =>
  `${String(i + 1).padStart(3, '0')}  export function token${i}(input: string): number { return input.length + ${i}; }`,
).join('\n')

export const GREP_TEXT = Array.from({ length: 25 }, (_, i) =>
  `src/parser.ts:${i * 7 + 3}: const tokens = tokenize(source, ${i});`,
).join('\n')

export const TOOLS = [
  {
    name: 'read_file',
    description: 'Read a file of the workspace.',
    input_schema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
  },
  {
    name: 'grep',
    description: 'Search the workspace for a pattern.',
    input_schema: { type: 'object', properties: { pattern: { type: 'string' } }, required: ['pattern'] },
  },
]

// The full transcript; a request at step k carries the first (1 + 2k) messages.
const TRANSCRIPT = [
  { role: 'user', content: [{ type: 'text', text: TASK_PROMPT }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'I will read the parser first.' },
      { type: 'tool_use', id: 'toolu_01', name: 'read_file', input: { path: 'src/parser.ts' } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_01', content: FILE_TEXT }] },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'The bug is probably in the tokenizer, let me search.' },
      { type: 'tool_use', id: 'toolu_02', name: 'grep', input: { pattern: 'tokenize' } },
    ],
  },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_02', content: GREP_TEXT }] },
  { role: 'assistant', content: [{ type: 'text', text: 'Fixed the off-by-one in tokenize.' }] },
]

/** Number of requests a complete task sends: one after the prompt and one after each tool result. */
export const TASK_STEPS = 3

export const FOLLOW_UP_PROMPT = 'Now add a regression test for it.'

function withBreakpoint(messages: unknown[]): unknown[] {
  const copy = structuredClone(messages) as Array<{ role: string; content: unknown }>
  const last = copy[copy.length - 1]!
  const blocks = last.content as Array<Record<string, unknown>>
  blocks[blocks.length - 1]!.cache_control = { type: 'ephemeral' }
  return copy
}

/**
 * Body of request `step` (0-based) of the task for client model `model`, as the client sends it.
 * Built fresh on every call: the caller may keep or mutate it without touching the fixture.
 */
export function taskRequest(model: string, step: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const messages = TRANSCRIPT.slice(0, 1 + 2 * step)
  return {
    model,
    max_tokens: 1024,
    stream: false,
    system: [{ type: 'text', text: SYSTEM_TEXT, cache_control: { type: 'ephemeral' } }],
    tools: structuredClone(TOOLS),
    messages: withBreakpoint(messages),
    ...extra,
  }
}

/** The next turn of the same conversation: the whole transcript plus a new user prompt. */
export function followUpRequest(model: string): Record<string, unknown> {
  const messages = [...TRANSCRIPT, { role: 'user', content: [{ type: 'text', text: FOLLOW_UP_PROMPT }] }]
  return { ...taskRequest(model, TASK_STEPS - 1), messages: withBreakpoint(messages) }
}
