import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guard (ROUT-1123, ROUT-607, RLY-628, RLY-629): routers.json, experiments.json, users.json, roles.json,
// settings.json and connections.json are rewritten while the server runs. A writeConfig() of the whole file from a copy read earlier
// overwrites every save made in between. Only the startup migrations may use writeConfig
// for these files; everything else goes through updateConfig.
// Temporary, removed by RLY-631: runtime writers of connections.json not yet moved, with their number of calls.
const PENDING_CONNECTIONS: Record<string, number> = {
  'modules/api/api.ts': 2, // model create and update
  'modules/api/connections.ts': 1, // DELETE /api/connections/:id
};

describe('runtime writers of routers, experiments, users, roles, settings and connections', () => {
  it('only startup migrations call writeConfig for them', () => {
    const src = fileURLToPath(new URL('../..', import.meta.url));
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(d, e.name)] : [],
      );
    const writersOf = (keys: string) => walk(src)
      .map((f) => ({ file: f, calls: readFileSync(f, 'utf-8').match(new RegExp(`writeConfig\\(\\s*['"\`](${keys})['"\`]`, 'g'))?.length ?? 0 }))
      .filter((w) => w.calls > 0)
      .map((w) => [relative(src, w.file).split(sep).join('/'), w.calls] as const);
    const atRuntime = (list: ReturnType<typeof writersOf>) => Object.fromEntries(list.filter(([f]) => !/migrat/.test(basename(f))));

    const writers = writersOf('routers|experiments|users|roles|settings');
    expect(atRuntime(writers)).toEqual({});
    expect(atRuntime(writersOf('connections'))).toEqual(PENDING_CONNECTIONS);
    // Sanity: the migrations are still found, so the pattern itself is working.
    expect(writers.length).toBeGreaterThan(0);
  });
});
