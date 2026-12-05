#!/usr/bin/env node
/**
 * Stand-in for `claude -p` where Claude Code is not installed (and in the automated tests): the same flags the
 * cache bench passes, a Messages request with cache breakpoints and tool definitions to ANTHROPIC_BASE_URL, a
 * tool loop, and a session log of the same shape. It is not Claude Code: its numbers only prove the bench.
 */
import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { parseArgs } from 'node:util';

if (process.argv.includes('--version')) {
  process.stdout.write('fake-claude 1 (cache-bench stand-in)\n');
  process.exit(0);
}

const { values } = parseArgs({
  options: {
    p: { type: 'string', short: 'p' }, 'output-format': { type: 'string' }, model: { type: 'string' },
    'setting-sources': { type: 'string' }, 'strict-mcp-config': { type: 'boolean' }, tools: { type: 'string' },
    allowedTools: { type: 'string' }, 'append-system-prompt': { type: 'string' }, 'session-id': { type: 'string' }, resume: { type: 'string' },
  },
});

const INSTRUCTIONS = 'You are a careful coding agent. Read before you edit, keep changes minimal, and explain each step. '.repeat(40);
const TOOLS = values.tools.split(',').map((name) => ({ name, description: `${name} of the workspace.`, input_schema: { type: 'object' } }));

const { ANTHROPIC_BASE_URL: baseUrl, ANTHROPIC_AUTH_TOKEN: token, CLAUDE_CONFIG_DIR: configDir } = process.env;
const sessionId = values.resume ?? values['session-id'];
const dir = join(configDir, 'projects', 'fake');
const historyFile = join(dir, `${sessionId}.history.json`);
await mkdir(dir, { recursive: true });
const history = values.resume ? JSON.parse(await readFile(historyFile, 'utf8')) : [];
history.push({ role: 'user', content: [{ type: 'text', text: values.p }] });

function withBreakpoint(messages) {
  const copy = structuredClone(messages);
  copy.at(-1).content.at(-1).cache_control = { type: 'ephemeral' };
  return copy;
}

function fail(message) {
  process.stdout.write(`${JSON.stringify({ type: 'result', is_error: true, result: message })}\n`);
  process.exit(1);
}

let text = '';
for (let round = 0; round < 10; round++) {
  const res = await fetch(`${baseUrl}/v1/messages`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({
      model: values.model, max_tokens: 1024, tools: TOOLS,
      system: [{ type: 'text', text: `${INSTRUCTIONS}\n${values['append-system-prompt'] ?? ''}`, cache_control: { type: 'ephemeral' } }],
      messages: withBreakpoint(history),
    }),
  });
  if (!res.ok) fail(`API Error: ${res.status} ${(await res.text()).slice(0, 300)}`);
  const message = await res.json();
  // One line per content block with the same message id, as Claude Code writes them.
  for (const block of message.content) {
    await appendFile(join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'assistant', sessionId, message: { id: message.id, model: message.model, content: [block], usage: message.usage } })}\n`);
  }
  history.push({ role: 'assistant', content: message.content });
  const calls = message.content.filter((b) => b.type === 'tool_use');
  text = message.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
  if (!calls.length) break;
  const file = await readFile(join(process.cwd(), 'src', 'parser.js'), 'utf8');
  history.push({ role: 'user', content: calls.map((c) => ({ type: 'tool_result', tool_use_id: c.id, content: file })) });
}
await writeFile(historyFile, JSON.stringify(history));
process.stdout.write(`${JSON.stringify({ type: 'result', is_error: false, session_id: sessionId, result: text })}\n`);
