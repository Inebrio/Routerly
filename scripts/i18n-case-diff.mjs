#!/usr/bin/env node
// Compares the dashboard locale files with a git ref (default release/0.6.1) after a sentence-case pass (ROUT-920).
// Passes only if, in every file, the keys match, the placeholders ({{...}}, $t(...), tags) match byte for byte, and
// every changed value differs from the old one only by letter case in that locale. Prints the changed-word count per locale.
// Usage: node scripts/i18n-case-diff.mjs [git-ref]
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

const ref = process.argv[2] ?? 'release/0.6.1';
const dir = 'packages/dashboard/src/locales';
const placeholders = s => [...s.matchAll(/\{\{[^}]*\}\}|\$t\([^)]*\)|<\/?[a-zA-Z][^>]*>|`[^`]*`/g)].map(m => m[0]);
const flatten = (o, prefix = '', out = new Map()) => {
  for (const [k, v] of Object.entries(o)) {
    const key = prefix ? `${prefix}.${k}` : k;
    if (v && typeof v === 'object') flatten(v, key, out);
    else out.set(key, v);
  }
  return out;
};
const problems = [];
const counts = {};
for (const file of readdirSync(dir).filter(f => f.endsWith('.json')).sort()) {
  const code = file.replace(/\.json$/, '');
  const oldText = execFileSync('git', ['show', `${ref}:${join(dir, file)}`], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const oldMap = flatten(JSON.parse(oldText));
  const newMap = flatten(JSON.parse(readFileSync(join(dir, file), 'utf8')));
  const oldKeys = [...oldMap.keys()].sort().join('\n');
  const newKeys = [...newMap.keys()].sort().join('\n');
  if (oldKeys !== newKeys) problems.push(`${code}: key set differs`);
  let changed = 0;
  for (const [key, oldValue] of oldMap) {
    const newValue = newMap.get(key);
    if (newValue === undefined || typeof oldValue !== 'string' || oldValue === newValue) continue;
    if (JSON.stringify(placeholders(oldValue)) !== JSON.stringify(placeholders(newValue))) problems.push(`${code} ${key}: placeholder changed`);
    if (oldValue.toLocaleLowerCase(code) !== newValue.toLocaleLowerCase(code)) problems.push(`${code} ${key}: more than letter case changed`);
    changed++;
  }
  counts[code] = changed;
}
for (const [code, n] of Object.entries(counts)) console.log(`${code.padEnd(6)} ${n} values`);
if (problems.length) {
  console.error(problems.slice(0, 50).join('\n'));
  console.error(`FAIL: ${problems.length} differences are not letter case only`);
  process.exit(1);
}
console.log(`OK: ${Object.keys(counts).length} files, keys and placeholders identical, changes are letter case only`);
