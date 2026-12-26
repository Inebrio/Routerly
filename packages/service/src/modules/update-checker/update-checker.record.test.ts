import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { describe, it, expect, vi } from 'vitest';
import type { UpdateInfo } from '@routerly/shared';

vi.mock('../notifications/emitter.js', () => ({ emitEvent: vi.fn() }));

import { CONFIG_PATHS } from '../../lib/paths.js';
import { UpdateChecker } from './update-checker.js';

describe('update announcement record on the real file system (RLY-632)', () => {
  it('replaces a record that is not JSON, which the locked update could not read', async () => {
    await mkdir(dirname(CONFIG_PATHS.updateAnnouncement), { recursive: true });
    await writeFile(CONFIG_PATHS.updateAnnouncement, '{ not json');
    vi.spyOn(console, 'warn').mockImplementation(() => {});

    const checker = new UpdateChecker();
    const found = { available: true, latestVersion: '9.9.9', currentVersion: '0.4.0', channel: 'stable' } as UpdateInfo;
    await (checker as unknown as { maybeAnnounce(r: UpdateInfo): Promise<void> }).maybeAnnounce(found);

    expect(JSON.parse(await readFile(CONFIG_PATHS.updateAnnouncement, 'utf-8'))).toMatchObject({ announcedVersion: '9.9.9' });
  });
});
