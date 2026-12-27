import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, extname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CONFIG_PATHS } from '../packages/service/src/lib/paths.js';

// Guard (RLY-687), twin of the service's modules/config/runtime-writers.test.ts for the code outside it: a file of
// the CLI or of the scripts that names a config file of the service and writes to disk takes the same
// proper-lockfile lock as the service, or is listed below with its reason. The check is per file, not per write:
// review a new write in a file that already passes.

const { base: _base, config: _config, data: _data, ...files } = CONFIG_PATHS;
const NAMES = Object.values(files).map((p) => basename(p).replaceAll('.', '\\.')).join('|');

const EXCEPTIONS: Record<string, string> = {
  'scripts/install.mjs': 'writes settings.json only when it is missing, and removes it when uninstalling',
  'scripts/capture-screenshots.mjs': 'temporary home, written before its service starts',
  'packages/cli/src/clients/claude-code.ts': "settings.json of Claude Code (~/.claude), not the service's",
};

/** In code a name is a string that is the file or ends in it: help texts that only mention it do not count. */
const NAMED_IN_CODE = new RegExp(`(['"\`])(?:[^'"\`\\n]*/)?(?:${NAMES})\\1`);
/** A shell script cannot take the lock: naming a file with an extension is enough to be looked at. */
const NAMED_IN_SHELL = new RegExp(`\\b(?:${Object.values(files).map((p) => basename(p)).filter((n) => extname(n)).join('|').replaceAll('.', '\\.')})\\b`);
/**
 * A write, or a way to get one: any `open` counts, whatever its flags, so writing through its FileHandle or
 * descriptor is covered; so does removing the file. The long names count wherever they appear (an import under
 * another name), the short ones only when called or imported under another name. A reader that trips this is listed
 * as an exception.
 */
const WRITES =
  /\b(?:(?:writeFile|appendFile|copyFile|truncate|symlink|createWriteStream|atomicWrite)\w*|(?:open|rename|cp|rm|unlink|link)(?:Sync)?(?=\s*\(|\s+as\s))/;

const CODE = ['.ts', '.mjs', '.js', '.cjs'];
const SHELL = ['.sh', '.ps1'];
const root = fileURLToPath(new URL('..', import.meta.url));

const walk = (d: string): string[] =>
  readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(join(d, e.name))) : [join(d, e.name)],
  );

const sources = ['packages/cli/src', 'scripts']
  .flatMap((d) => walk(join(root, d)))
  .filter((f) => [...CODE, ...SHELL].includes(extname(f)) && !/\.test\.\w+$/.test(f))
  .map((f) => {
    const shell = SHELL.includes(extname(f));
    const comment = shell ? /^\s*#/ : /^\s*(\/\/|\/\*|\*)/;
    const code = readFileSync(f, 'utf-8').split('\n').filter((l) => !comment.test(l)).join('\n');
    return { file: relative(root, f).split(sep).join('/'), shell, code };
  });

const writers = sources.filter((s) => (s.shell ? NAMED_IN_SHELL.test(s.code) : NAMED_IN_CODE.test(s.code) && WRITES.test(s.code)));
const locks = (code: string) => code.includes("'proper-lockfile'") && /\.lock\(/.test(code);

describe('writers of the service config files outside the service', () => {
  it('each takes the lock of the service or is a listed exception', () => {
    const unguarded = writers.filter((w) => !locks(w.code) && !(w.file in EXCEPTIONS)).map((w) => w.file);
    expect(unguarded).toEqual([]);
  });

  it.each([
    "const h = await open(file, 'r+'); await h.write(text);",
    'const fd = fs.openSync(file, flags); fs.writeSync(fd, text);',
    "import { open as openFile } from 'node:fs/promises';",
    "import { writeFile as save } from 'node:fs/promises';",
    'await fs.promises.cp(source, file);',
    'await truncate(file);',
    'symlinkSync(other, file);',
    'await rm(file, { force: true });',
    'unlinkSync(file);',
  ])('sees a write in %s', (code) => {
    expect(WRITES.test(code)).toBe(true);
  });

  it.each(["await readFile(file, 'utf-8');", 'return { open: true };', "console.log('rename the file');"])(
    'sees no write in %s',
    (code) => {
      expect(WRITES.test(code)).toBe(false);
    },
  );

  it('every exception is still needed, and the recovery is still seen', () => {
    const unlocked = writers.filter((w) => !locks(w.code)).map((w) => w.file);
    expect(Object.keys(EXCEPTIONS).filter((f) => !unlocked.includes(f))).toEqual([]);
    expect(writers.map((w) => w.file)).toContain('packages/cli/src/lib/local-login.ts');
  });
});
