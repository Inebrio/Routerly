#!/usr/bin/env node
// Checks the "first result" path of the README "Quick proof" section (ROUT-733).
//   --check-help   every `routerly <cmd>` line of the Quick Start must exist (`<cmd> --help` exits 0)
//   --check-ui     the dashboard path named in the README (Usage › the call › Trace Log) exists in the en locale
//   --time <file>  runs the same `routerly` lines in order and writes per-step timings to <file> (JSON)
// Uses only the Node.js standard library. Commands run with the environment of the caller.
import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const readme = readFileSync(join(root, 'README.md'), 'utf8');
const start = readme.indexOf('## Quick proof');
if (start === -1) { process.stderr.write('FAIL: section "## Quick proof" not found in README.md\n'); process.exit(1); }
const end = readme.indexOf('\n## ', start + 1);
const section = readme.slice(start, end === -1 ? undefined : end);

// Every ```bash block of the section: join `\` continuations, split `a && b`, keep `routerly …` and `curl localhost…` steps.
const base = process.env.FR_URL; // optional: target instance, replaces the README URL
const commands = [];
for (const block of section.matchAll(/```bash\n([\s\S]*?)```/g)) {
  for (const raw of block[1].replace(/\\\n/g, ' ').split('\n')) {
    for (const part of raw.replace(/ +# .*$/, '').split(' && ')) {
      let line = part.trim().replaceAll('http://localhost:3000', base ?? 'http://localhost:3000');
      if (base) line = line.replace('curl localhost:3000', `curl ${base}`);
      // README placeholders come from the environment (values never written to output).
      if (/^routerly auth login /.test(line)) line += ' --password "$FR_PASSWORD"';
      if (/^(routerly|curl localhost)/.test(line)) commands.push(line);
    }
  }
}
// A green run with zero commands is a false green.
if (!commands.length) { process.stderr.write('FAIL: no routerly/curl command found in "## Quick proof"\n'); process.exit(1); }

const mode = process.argv[2];
if (mode === '--check-help') {
  let failed = 0;
  for (const cmd of commands.filter(c => c.startsWith('routerly'))) {
    const words = cmd.split(/\s+/);
    // Subcommand path: leading lowercase words only (stops at flags, quoted values, arguments).
    const sub = [];
    for (const w of words.slice(1)) {
      if (!/^[a-z][a-z-]*$/.test(w)) break;
      sub.push(w);
    }
    const res = spawnSync('routerly', [...sub, '--help'], { encoding: 'utf8' });
    const ok = res.status === 0;
    if (!ok) failed++;
    process.stdout.write(`${ok ? 'OK  ' : 'FAIL'} routerly ${sub.join(' ')} --help\n`);
  }
  process.exit(failed ? 1 : 0);
}

if (mode === '--check-ui') {
  // AC3: the README says `Usage › the call › Trace Log`; those labels must exist in the dashboard (en locale).
  const en = JSON.parse(readFileSync(join(root, 'packages/dashboard/src/locales/en.json'), 'utf8'));
  const m = section.match(/\*\*Usage › the call › ([^*]+)\*\*/);
  const want = m?.[1];
  const ok = want === en.usage?.record?.sections?.traceLog && en.app?.nav?.usage === 'Usage';
  process.stdout.write(`${ok ? 'OK  ' : 'FAIL'} README trace path "${m?.[0]}" vs dashboard "${en.usage?.record?.sections?.traceLog}"\n`);
  process.exit(ok ? 0 : 1);
}

if (mode === '--time') {
  const out = process.argv[3];
  if (!out) { process.stderr.write('usage: first-result.mjs --time <out.json>\n'); process.exit(2); }
  const steps = [];
  const t0 = Date.now();
  let token = '';
  for (const raw of commands) {
    const cmd = raw.replace('sk-rt-…', token); // token printed once by `router create`
    const s = Date.now();
    const res = spawnSync('bash', ['-c', cmd], { encoding: 'utf8', stdio: 'pipe' });
    token = res.stdout.match(/sk-rt-[\w-]+/)?.[0] ?? token;
    const ms = Date.now() - s;
    steps.push({ command: raw, exit: res.status, ms });
    process.stdout.write(`${res.status === 0 ? 'OK  ' : 'FAIL'} ${ms} ms  ${raw}\n`);
    if (res.status !== 0) break;
  }
  const total = Date.now() - t0;
  writeFileSync(out, JSON.stringify({ total_ms: total, steps }, null, 2) + '\n');
  process.exit(steps.every(s => s.exit === 0) ? 0 : 1);
}

process.stderr.write('usage: first-result.mjs --check-help | --check-ui | --time <out.json>\n');
process.exit(2);
