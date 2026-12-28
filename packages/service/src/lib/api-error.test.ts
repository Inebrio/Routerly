import { describe, it, expect, vi } from 'vitest';
import type { FastifyReply } from 'fastify';
import { apiError, forbidden, plainError, redactErrorBody } from './api-error.js';

describe('redactErrorBody', () => {
  it('never touches the code and fills a catalog sentence again with cleaned params', () => {
    expect(redactErrorBody(apiError('sso_role_missing', { role: 'role-hunter2' }), ['hunter2', 'role'])).toEqual({ error: 'sso_role_missing', message: 'Mapped role "[redacted]-[redacted]" does not exist', params: { role: '[redacted]-[redacted]' } });
  });

  it('cleans a sentence of its own and the field messages', () => {
    const body = plainError('sso_failed', 'bad hunter2', [{ path: 'x', message: 'hunter2 refused' }]);
    expect(redactErrorBody(body, ['hunter2'])).toEqual({ error: 'sso_failed', message: 'bad [redacted]', fields: [{ path: 'x', message: '[redacted] refused' }] });
  });
});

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
