/**
 * Test-only preload (ROUT-655): sends the service's `fetch` calls to GitHub and Copilot hosts to the provider
 * mock, so the device flow and the token exchange run without a real account.
 *
 *   node --import ./tools/provider-mocks/github-fetch.mjs packages/service/dist/index.js
 *
 * `PROVIDER_MOCK_URL` (default http://127.0.0.1:4010). Any other path on those hosts fails.
 */
const mock = process.env.PROVIDER_MOCK_URL ?? 'http://127.0.0.1:4010';
const real = globalThis.fetch;
const KNOWN = ['/login/device/code', '/login/oauth/access_token', '/copilot_internal/v2/token', '/chat/completions', '/models'];

globalThis.fetch = (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const github = url.hostname === 'github.com' || url.hostname === 'api.github.com'
    || url.hostname === 'githubcopilot.com' || url.hostname.endsWith('.githubcopilot.com');
  if (!github) return real(input, init);
  if (!KNOWN.includes(url.pathname)) return Promise.reject(new Error(`github-fetch: unexpected call to ${url.host}${url.pathname}`));
  return real(new URL(url.pathname, mock), init);
};
