import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guard (ROUT-1123): routers.json and experiments.json are rewritten while the server
// runs by requests, judges and cascades. A writeConfig() of the whole file from a copy
// read earlier overwrites every save made in between. Only the startup migrations may
// use writeConfig for these two files; everything else goes through updateConfig.
describe('runtime writers of routers.json and experiments.json', () => {
  it('only startup migrations call writeConfig for them', () => {
    const src = fileURLToPath(new URL('../..', import.meta.url));
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(d, e.name)] : [],
      );
    const writers = walk(src)
      .filter((f) => /writeConfig\(\s*['"`](routers|experiments)['"`]/.test(readFileSync(f, 'utf-8')))
      .map((f) => relative(src, f).split(sep).join('/'));

    const runtime = writers.filter((f) => !/migrat/.test(basename(f)));
    expect(runtime).toEqual([]);
    // Sanity: the migrations are still found, so the pattern itself is working.
    expect(writers.length).toBeGreaterThan(0);
  });
});
