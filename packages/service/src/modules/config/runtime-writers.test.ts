import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Guard (ROUT-1123, ROUT-607, RLY-628, RLY-629, RLY-631, RLY-632): every config file can be rewritten while the
// server runs, and a writeConfig() of the whole file from a copy read earlier overwrites every save made in
// between. Only the startup migrations may use writeConfig, whatever the key; everything else goes through
// updateConfig (updateModels for a model with its connection).

/** Where the name appears without writing anything: the definition, the container registration and its type. */
const MAY_NAME_IT = ['modules/config/loader.ts', 'modules/config/index.ts', 'core/tokens.ts'];
/** A call with any argument: a literal key, a variable one, or through an object (`store.writeConfig(`). */
const CALL = /(?<!function )\bwriteConfig\s*(?:<[^>()]*>)?\s*\(\s*[^)\s]/;
const COMMENT_LINE = /^\s*(\/\/|\/\*|\*)/;

describe('runtime writers of the config files', () => {
  it('only startup migrations use writeConfig', () => {
    const src = fileURLToPath(new URL('../..', import.meta.url));
    const walk = (d: string): string[] =>
      readdirSync(d, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? walk(join(d, e.name)) : e.name.endsWith('.ts') && !e.name.endsWith('.test.ts') ? [join(d, e.name)] : [],
      );
    const users = walk(src)
      .map((f) => ({ file: relative(src, f).split(sep).join('/'), code: readFileSync(f, 'utf-8').split('\n').filter((l) => !COMMENT_LINE.test(l)).join('\n') }))
      // Importing or re-exporting it counts too: an alias would hide the call.
      .filter(({ file, code }) => CALL.test(code) || (!MAY_NAME_IT.includes(file) && /\bwriteConfig\b/.test(code)))
      .map((u) => u.file);
    const atRuntime = users.filter((f) => !/migrat/.test(basename(f)));

    expect(atRuntime).toEqual([]);
    // Sanity: the migrations are still found, so the pattern itself is working.
    expect(users.length).toBeGreaterThan(0);
  });
});
