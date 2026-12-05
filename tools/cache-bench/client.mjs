/** Running Claude Code (`claude -p`) and reading back the counters of its session log. */
import { spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fromClaudeUsage } from './metrics.mjs';

/** Tools the task is allowed to use: the same set for every run, since tools open the cached prefix. */
export const TOOLS = 'Read,Glob,Grep';

export const CACHE_TTL_ENV = { '5m': { FORCE_PROMPT_CACHING_5M: '1' }, '1h': { ENABLE_PROMPT_CACHING_1H: '1' }, client: {} };

const INHERITED = /^(ANTHROPIC_|CLAUDE|FORCE_PROMPT_CACHING|ENABLE_PROMPT_CACHING)/;
const DIRECT_AUTH = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'];

/**
 * Environment of one run. Every ANTHROPIC_* and CLAUDE* variable of the shell is dropped, so a base URL left
 * in the environment can never turn a direct run into a routed one. `target` is `{ baseUrl, token }` for a run
 * against a given server, or undefined for a direct run with the operator's own provider credential.
 * `cacheTtl` `5m` (default) or `1h` pins the cache lifetime of every run: left to itself Claude Code picks it
 * from how it is signed in, so a direct run and a routed one would not be comparable. `client` leaves it alone.
 */
export function clientEnv(configDir, target, source = process.env, cacheTtl = '5m') {
  const env = Object.fromEntries(Object.entries(source).filter(([k]) => !INHERITED.test(k)));
  if (target) {
    env.ANTHROPIC_BASE_URL = target.baseUrl;
    env.ANTHROPIC_AUTH_TOKEN = target.token;
  } else {
    for (const k of DIRECT_AUTH) if (source[k]) env[k] = source[k];
  }
  return {
    ...env,
    CLAUDE_CONFIG_DIR: configDir,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    // Memory notes written by one run would change the prompt of the next one.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    DISABLE_AUTOUPDATER: '1',
    DISABLE_TELEMETRY: '1',
    ...CACHE_TTL_ENV[cacheTtl],
  };
}

export function clientArgs({ prompt, model, sessionId, resume, nonce }) {
  return [
    '-p', prompt,
    '--output-format', 'json',
    '--model', model,
    '--setting-sources', '',
    '--strict-mcp-config',
    '--tools', TOOLS,
    '--allowedTools', TOOLS,
    // The same length in every run; it makes the instructions and the task of each run start cold.
    '--append-system-prompt', `cache-bench run ${nonce}`,
    resume ? '--resume' : '--session-id', sessionId,
  ];
}

export function run(bin, args, { env, cwd, timeoutMs = 600_000 }) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, stdout, stderr: String(e.message) }); });
    child.on('close', (code, signal) => { clearTimeout(timer); resolve({ code: code ?? -1, stdout, stderr: signal ? `${stderr} (killed: ${signal})` : stderr }); });
  });
}

/** One turn of a conversation; throws with what the client said when it failed. */
export async function runTurn(bin, turn, options) {
  const { code, stdout, stderr } = await run(bin, clientArgs(turn), options);
  let result;
  try { result = JSON.parse(stdout.trim().split('\n').at(-1) ?? ''); } catch { result = undefined; }
  if (code !== 0 || result?.is_error) {
    const said = String(result?.result ?? (stderr || stdout)).trim().slice(0, 400);
    throw new Error(`claude exited with ${code}: ${said || 'no output'}`);
  }
}

/**
 * Assistant messages of a session, from `<config dir>/projects/<project>/<session>.jsonl`, in order.
 * Claude Code writes one line per content block of a message, all with the same id: the last one holds the
 * final output count. Lines the client wrote itself (model `<synthetic>`) are not provider calls.
 */
export async function readSession(configDir, sessionId) {
  const projects = join(configDir, 'projects');
  const messages = new Map();
  for (const project of await readdir(projects).catch(() => [])) {
    const text = await readFile(join(projects, project, `${sessionId}.jsonl`), 'utf8').catch(() => '');
    for (const line of text.split('\n')) {
      if (!line.trim()) continue;
      let entry;
      try { entry = JSON.parse(line); } catch { continue; }
      const message = entry.type === 'assistant' ? entry.message : undefined;
      if (!message?.usage || message.model === '<synthetic>') continue;
      messages.set(message.id, { id: message.id, model: message.model, ...fromClaudeUsage(message.usage) });
    }
  }
  return [...messages.values()];
}
