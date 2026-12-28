import { describe, it, expect, vi } from 'vitest';
import type { FastifyReply } from 'fastify';
import { apiError, forbidden } from './api-error.js';

describe('apiError', () => {
  it('fills the sentence with the params and keeps them', () => {
    expect(apiError('email_taken', { email: 'a@b.it' })).toEqual({ error: 'email_taken', message: 'The email a@b.it is already in use', params: { email: 'a@b.it' } });
  });

  it('always carries params, empty when the sentence has none, and the fields when given', () => {
    expect(apiError('unauthorized')).toEqual({ error: 'unauthorized', message: 'Unauthorized', params: {} });
    const fields = [{ path: 'email', message: 'required' }];
    expect(apiError('required_fields', { fields: 'email' }, fields).fields).toBe(fields);
  });

  it('leaves a value that looks like a template as it is', () => {
    expect(apiError('role_exists', { role: '$& {{total}}' }).message).toBe('Role "$& {{total}}" already exists');
  });

  it('forbidden answers 403 naming every permission', () => {
    const reply = { status: vi.fn().mockReturnThis(), send: vi.fn().mockReturnThis() };
    forbidden(reply as unknown as FastifyReply, ['model:read', 'router:read']);
    expect(reply.status).toHaveBeenCalledWith(403);
    expect(reply.send).toHaveBeenCalledWith({ error: 'forbidden', message: 'Required permission: model:read, router:read', params: { permission: 'model:read, router:read' } });
  });
});
