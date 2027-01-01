import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { API_ERROR_MESSAGES, SSO_TEST_MESSAGES } from '@routerly/shared';
import i18n from '../i18n';
import { apiErrorText, ssoErrorText, ssoRedirectBody, testOutcomeText } from './apiErrorText';
import { verify2fa } from '../api';

const locales = path.resolve(__dirname, '../locales');
const placeholders = (s: string) => [...s.matchAll(/\{\{(\w+)\}\}/g)].map(m => m[1]!).sort();

describe('apiErrorText', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });

  it('translates a catalog code with its params', async () => {
    await i18n.changeLanguage('it');
    expect(apiErrorText({ error: 'email_taken', message: 'x', params: { email: 'a@b.it' } })).toBe("L'email a@b.it è già in uso");
    expect(apiErrorText({ error: 'invalid_credentials', params: {} })).toBe('Email o password non valide');
  });

  it('leaves the service sentence for an unknown code, no params or a missing value', () => {
    expect(apiErrorText({ error: 'token_weak', params: {} })).toBeUndefined();
    expect(apiErrorText({ error: 'toString', params: {} })).toBeUndefined();
    expect(apiErrorText({ error: 'token_forbidden_for_api_token', message: 'Open gateways are created from a session' })).toBeUndefined();
    expect(apiErrorText({ error: 'role_assigned', params: { role: 'dev', total: 2 } })).toBeUndefined();
    expect(apiErrorText(null)).toBeUndefined();
  });

  it('keeps a value that looks like markup or i18next syntax as typed', () => {
    const role = '<b>&{{total}} $t(app.nav.models)';
    expect(apiErrorText({ error: 'role_exists', params: { role } })).toBe(`Role "${role}" already exists`);
  });

  it('names the pages of the sso_managed sentence in the language', async () => {
    await i18n.changeLanguage('it');
    expect(apiErrorText({ error: 'sso_managed', params: {} })).toContain(`${i18n.t('app.nav.settings')} › ${i18n.t('settings.tabs.access')}`);
  });

  it('has every catalog code in every language with the same placeholders', () => {
    for (const file of fs.readdirSync(locales).filter(f => f.endsWith('.json'))) {
      const texts = JSON.parse(fs.readFileSync(path.join(locales, file), 'utf8')).apiErrors as Record<string, string>;
      expect(Object.keys(texts).sort(), file).toEqual([...Object.keys(API_ERROR_MESSAGES), 'model_not_selectable'].sort());
      for (const [code, message] of Object.entries(API_ERROR_MESSAGES)) {
        expect(placeholders(texts[code]!), `${file} ${code}`).toEqual(placeholders(message));
      }
    }
  });

  it('en.json is the catalog', () => {
    const { model_not_selectable: _derived, ...en } = JSON.parse(fs.readFileSync(path.join(locales, 'en.json'), 'utf8')).apiErrors;
    expect(en).toEqual(API_ERROR_MESSAGES);
  });

  it('says the variant of the code through its reason', async () => {
    await i18n.changeLanguage('it');
    expect(apiErrorText({ error: 'sso_unreachable', reason: 'sso_idp_timeout', params: { host: 'idp.test', seconds: 10 } }))
      .toBe('Il provider di identità è irraggiungibile (idp.test): nessuna risposta in 10 s');
    expect(apiErrorText({ error: 'local_login_unsafe', reason: 'local_login_no_provider', params: {} }))
      .toContain(`"${i18n.t('access.form.test')}"`);
  });

  it('leaves the service sentence for a reason that is not a variant of the code', () => {
    expect(apiErrorText({ error: 'sso_failed', reason: 'sso_idp_timeout', params: { host: 'h', seconds: 1 } })).toBeUndefined();
    expect(apiErrorText({ error: 'sso_failed', reason: 'newer_variant', params: {} })).toBeUndefined();
    expect(apiErrorText({ error: 'sso_failed', reason: 'toString', params: {} })).toBeUndefined();
    expect(apiErrorText({ error: 'sso_failed', reason: 7, params: {} })).toBeUndefined();
    // A variant is not a code.
    expect(apiErrorText({ error: 'sso_account_not_found', params: {} })).toBeUndefined();
  });
});

describe('outcome of the test connection', () => {
  afterEach(async () => { await i18n.changeLanguage('en'); });
  const at = '2026-01-01T00:00:00.000Z';

  it('translates a success and a failure, just run or saved', async () => {
    await i18n.changeLanguage('it');
    expect(testOutcomeText({ ok: true, at, message: 'x', reason: 'sso_test_discovery', params: { issuer: 'https://idp.test' } }))
      .toBe('Documento di discovery letto (https://idp.test)');
    expect(testOutcomeText({ ok: false, at, message: 'x', error: 'sso_unreachable', reason: 'sso_directory_unreachable', params: { cause: 'ECONNREFUSED' } }))
      .toBe('Directory irraggiungibile: ECONNREFUSED');
    expect(testOutcomeText({ ok: false, at, message: 'x', error: 'sso_invalid_credentials', params: {} }))
      .toBe(i18n.t('apiErrors.sso_invalid_credentials'));
  });

  it('shows the message of an outcome saved without the codes, or with a value missing', async () => {
    await i18n.changeLanguage('it');
    expect(testOutcomeText({ ok: true, at, message: 'Discovery document read' })).toBe('Discovery document read');
    expect(testOutcomeText({ ok: false, at, message: 'unreachable: x' })).toBe('unreachable: x');
    expect(testOutcomeText({ ok: true, at, message: 'read', reason: 'sso_test_discovery', params: {} })).toBe('read');
  });

  it('has every success sentence in every language with the same placeholders', () => {
    for (const file of fs.readdirSync(locales).filter(f => f.endsWith('.json'))) {
      const texts = JSON.parse(fs.readFileSync(path.join(locales, file), 'utf8')).access.testOutcome as Record<string, string>;
      expect(Object.keys(texts).sort(), file).toEqual(Object.keys(SSO_TEST_MESSAGES).sort());
      for (const [reason, message] of Object.entries(SSO_TEST_MESSAGES)) {
        expect(placeholders(texts[reason]!), `${file} ${reason}`).toEqual(placeholders(message));
        if (file === 'en.json') expect(texts[reason]).toBe(message);
      }
    }
  });
});

describe('single sign-on refusals', () => {
  const redirect = (query: string) => ssoErrorText(ssoRedirectBody(new URLSearchParams(query)));

  it('translates the code when the sentence is the catalog one, or missing', () => {
    expect(redirect(`sso_error=sso_no_group&sso_message=${encodeURIComponent(API_ERROR_MESSAGES.sso_no_group)}`)).toBe(API_ERROR_MESSAGES.sso_no_group);
    expect(redirect('sso_error=sso_disabled')).toBe(API_ERROR_MESSAGES.sso_disabled);
  });

  it('translates the variant left on the address, and never a forged one', async () => {
    const params = encodeURIComponent('{"claim":"email"}');
    expect(redirect(`sso_error=sso_failed&sso_reason=sso_claim_missing&sso_message=m&sso_params=${params}`)).toBe('The ID token has no email claim');
    expect(redirect(`sso_error=sso_failed&sso_reason=sso_ticket_invalid&sso_message=${encodeURIComponent(API_ERROR_MESSAGES.sso_ticket_invalid)}`))
      .toBe(API_ERROR_MESSAGES.sso_ticket_invalid);
    expect(redirect('sso_error=sso_failed&sso_reason=sso_ticket_invalid')).toBe(API_ERROR_MESSAGES.sso_ticket_invalid);
    // A variant of another code is not this code's sentence.
    expect(redirect('sso_error=sso_disabled&sso_reason=sso_ticket_invalid')).toBe('Single sign-on failed');
    expect(redirect('sso_error=sso_failed&sso_reason=sso_ticket_invalid&sso_message=m')).toBe('Single sign-on failed: m');
  });

  it('keeps a sentence that says more than the code, and falls back on anything unreadable', () => {
    expect(redirect('sso_error=sso_unreachable&sso_message=timeout')).toBe('Single sign-on failed: timeout');
    expect(redirect('sso_error=sso_role_missing')).toBe('Single sign-on failed');
    expect(redirect('sso_error=sso_role_missing&sso_message=m&sso_params=%5B1%5D')).toBe('Single sign-on failed: m');
    expect(redirect('sso_error=sso_role_missing&sso_message=m&sso_params=%7B%22role%22%3A%7B%7D%7D')).toBe('Single sign-on failed: m');
    expect(redirect(`sso_error=sso_role_missing&sso_params=${encodeURIComponent('{"role":"<b>$t(app.tagline)"}')}`)).toBe('Mapped role "<b>$t(app.tagline)" does not exist');
  });
});

describe('401: only a session that ended signs out', () => {
  const answer = (status: number, body: unknown) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });
  const wrongCode = () => answer(401, { error: 'totp_invalid', message: 'Invalid 2FA code', params: {} });
  const expired = () => answer(401, { error: 'unauthorized', message: 'Unauthorized', params: {} });
  const refreshed = () => answer(200, { token: 'e30.x' });

  function session(...answers: Response[]) {
    localStorage.setItem('lr_token', 'old');
    localStorage.setItem('lr_refresh_token', 'r');
    const fetchMock = vi.fn(async () => answers.shift()!);
    vi.stubGlobal('fetch', fetchMock);
    return () => fetchMock.mock.calls.map(c => String((c as unknown[])[0]));
  }
  afterEach(() => { vi.unstubAllGlobals(); localStorage.clear(); });

  it('a wrong credential shows its message, without refresh or sign-out', async () => {
    const urls = session(wrongCode());
    await expect(verify2fa('u', '000000')).rejects.toMatchObject({ message: 'Invalid 2FA code', status: 401, code: 'totp_invalid' });
    expect(urls()).toEqual(['/api/auth/2fa/verify']);
    expect(localStorage.getItem('lr_token')).toBe('old');
  });

  it('an expired token followed by a wrong credential does not sign out', async () => {
    const urls = session(expired(), refreshed(), wrongCode());
    await expect(verify2fa('u', '000000')).rejects.toMatchObject({ code: 'totp_invalid' });
    expect(urls()).toEqual(['/api/auth/2fa/verify', '/api/auth/refresh', '/api/auth/2fa/verify']);
    expect(localStorage.getItem('lr_token')).not.toBeNull();
  });

  it.each([
    ['unauthorized', { error: 'unauthorized', params: {} }],
    ['account_suspended', { error: 'account_suspended', params: {} }],
    ['a sentence (older service or proxy)', { error: 'Unauthorized' }],
    ['no JSON', '<html>401</html>'],
  ])('%s ends the session', async (_name, body) => {
    session(answer(401, body), answer(401, { error: 'refresh_token_invalid', params: {} }));
    await expect(verify2fa('u', '000000')).rejects.toThrow();
    expect(localStorage.getItem('lr_token')).toBeNull();
    expect(localStorage.getItem('lr_refresh_token')).toBeNull();
  });
});
