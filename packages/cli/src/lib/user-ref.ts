import chalk from 'chalk';
import { api, ApiError } from '../api.js';
import type { UserConfig } from '@routerly/shared';

/** The users list needs `user:read`: without it (403) callers show ids instead of emails. */
export async function listUsersOrNone(): Promise<{ users: UserConfig[]; readable: boolean }> {
  try {
    return { users: await api<UserConfig[]>('GET', '/api/users'), readable: true };
  } catch (err) {
    if (err instanceof ApiError && err.status === 403) return { users: [], readable: false };
    throw err;
  }
}

export function userLabel(userId: string, users: UserConfig[]): string {
  return users.find(u => u.id === userId)?.email ?? chalk.gray(`(${userId.slice(0, 8)}…)`);
}

/**
 * `--user <email or id>`. Only an email is looked up; anything else is an id the API validates,
 * so a caller allowed to write but not to read users can still assign one.
 */
export async function resolveUserRef(ref: string): Promise<string> {
  if (!ref.includes('@')) return ref;
  const user = (await api<UserConfig[]>('GET', '/api/users')).find(u => u.email === ref);
  if (!user) {
    console.error(chalk.red(`User "${ref}" not found.`));
    process.exit(1);
  }
  return user.id;
}
