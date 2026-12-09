import { z } from 'zod';
import { readConfig } from '../config/loader.js';

/** `userId` of a router or experiment token (ROUT-1359): `null` means not assigned. */
export const tokenUserSchema = z.string().min(1).nullable();

/** 404 body when the id names no account of this installation, `null` when it does or none was sent. */
export async function unknownUserBody(userId: string | null | undefined) {
  if (userId == null || (await readConfig('users')).some(u => u.id === userId)) return null;
  return { error: 'user_not_found', message: 'User not found', fields: [{ path: 'userId', message: 'unknown user' }] };
}
