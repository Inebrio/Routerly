import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import lockfile from 'proper-lockfile';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { UpdateInfo } from '@routerly/shared';

vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn() }));

import { CONFIG_PATHS } from '../../lib/paths.js';
import { updateConfig } from '../config/loader.js';
import { emitEvent } from '../notifications/emitter.js';
import { UpdateChecker } from './update-checker.js';

const file = CONFIG_PATHS.updateAnnouncement;
const found = { available: true, latestVersion: '9.9.9', currentVersion: '0.4.0', channel: 'stable' } as UpdateInfo;
const announce = () =>
  (new UpdateChecker() as unknown as { maybeAnnounce(r: UpdateInfo): Promise<void> }).maybeAnnounce(found);

describe('update announcement record on the real file system (RLY-632)', () => {
  beforeEach(async () => {
    vi.mocked(emitEvent).mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, '{ not json');
  });

  it('replaces a record that is not JSON', async () => {
    await announce();

    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject({ announcedVersion: '9.9.9' });
  });

  it('leaves the broken record alone while another writer holds the lock', async () => {
    const release = await lockfile.lock(file);
    const done = announce();
    await vi.waitFor(() => expect(emitEvent).toHaveBeenCalled());
    await delay(100);

    const whileLocked = await readFile(file, 'utf-8').catch((err: NodeJS.ErrnoException) => err.code);
    await release();
    await done;

    expect(whileLocked).toBe('{ not json');
    expect(JSON.parse(await readFile(file, 'utf-8'))).toMatchObject({ announcedVersion: '9.9.9' });
  });

  it('is not replaced by an update that did not ask for it', async () => {
    await expect(updateConfig('updateAnnouncement', () => ({}))).rejects.toThrow(SyntaxError);

    expect(await readFile(file, 'utf-8')).toBe('{ not json');
  });
});
