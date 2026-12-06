/** What keeps a bench run off a production instance and away from other users of the same quota. */
import { execFile } from 'node:child_process';
import { lookup } from 'node:dns/promises';
import { promisify } from 'node:util';

/** Addresses the bench never configures; ROUTERLY_BENCH_REFUSED_HOSTS (comma separated) adds to them. */
export const REFUSED_HOSTS = ['192.168.1.37'];

/** Throws when the host of `url`, by name or by any address it resolves to, is refused. */
export async function assertAllowedHost(url, refused, resolve = (host) => lookup(host, { all: true })) {
  const host = new URL(url).hostname.replace(/^\[|\]$/g, '');
  const addresses = await resolve(host).then((found) => found.map((a) => a.address), () => []);
  const hit = [host, ...addresses].map((a) => a.replace(/^::ffff:/, '')).find((a) => refused.includes(a));
  if (hit) throw new Error(`${url} points at ${hit}, a production instance the cache bench never configures`);
}

/** Process ids of the Claude Code processes running on this machine. */
export async function claudeProcesses() {
  const { stdout } = await promisify(execFile)('ps', ['-A', '-o', 'pid=,comm=']);
  return stdout.split('\n').map((line) => line.trim().split(/\s+/)).filter(([, name]) => name === 'claude' || name === 'claude.exe').map(([pid]) => Number(pid));
}
