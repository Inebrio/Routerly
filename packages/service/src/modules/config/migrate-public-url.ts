import { readConfig, writeConfig } from './loader.js';
import { backupConfigFile } from './backup.js';

/** The value the loader used to write into every new settings.json before ROUT-1282. */
const OLD_DEFAULT = 'http://localhost:3000';

/**
 * ROUT-1282: publicUrl is no longer seeded with http://localhost:3000, so the gateway address
 * follows the request origin until the operator sets one. Removes that exact old default only;
 * any other value is the operator's choice and stays (L12). Backs up settings.json first.
 * The caller runs it through `runOnce`, so an operator who sets that value later keeps it.
 */
export async function migratePublicUrlDefault(): Promise<boolean> {
  const settings = await readConfig('settings');
  if (settings.publicUrl !== OLD_DEFAULT) return false;
  await backupConfigFile('settings', 'pre-public-url-default');
  const { publicUrl: _old, ...rest } = settings;
  await writeConfig('settings', rest);
  return true;
}
