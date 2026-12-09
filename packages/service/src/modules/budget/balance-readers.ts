import type { ModelConfig, ProviderConnection } from '@routerly/shared';
import type { FastifyBaseLogger } from 'fastify';
import { connectionEndpoint } from '../provider/resolve.js';
import { resolveOpenAICodexAuth } from '../reverse-proxy/lanes/openaiOAuthForward.js';
import { QuotaReadError, type QuotaReader } from './provider-read.js';
import type { ReaderReading } from './provider-quota.js';

/**
 * Readers of a prepaid balance and of a ChatGPT account (ROUT-1366). Sources and what is verified:
 * docs/reference/quota-sources.md. The connection's credential goes only to the provider's official host over https,
 * redirects refused: a connection through a proxy has no reader. Provider text never reaches an error or a log.
 */

type Json = Record<string, unknown>;

function invalid(): never {
  throw new QuotaReadError('invalid_response');
}
const record = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? v as Json : invalid());
/** A number or a decimal string; `Number('')` is 0, so an empty or missing amount is refused. */
function money(v: unknown): number {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : invalid();
}
const left = (v: unknown) => Math.max(0, money(v));
const balance = (remaining: number): ReaderReading => ({ window: 'balance', unit: 'usd', remaining });

async function getJson(url: string, headers: Record<string, string>, signal: AbortSignal): Promise<Json> {
  const res = await fetch(url, { headers: { Accept: 'application/json', ...headers }, redirect: 'error', signal });
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new QuotaReadError(res.status === 401 || res.status === 403 ? 'auth' : res.status === 429 ? 'rate_limited' : 'invalid_response');
  }
  return record(await res.json().catch(invalid));
}

/** DeepSeek: one entry per currency. An empty USD beside money in another currency is not an empty account. */
function deepseek(body: Json): ReaderReading[] {
  const infos = Array.isArray(body['balance_infos']) ? body['balance_infos'].map(record) : invalid();
  const amounts = new Map(infos.map(i => [String(i['currency']), left(i['total_balance'])]));
  const usd = amounts.get('USD');
  amounts.delete('USD');
  const others: ReaderReading[] = [...amounts].filter(([, v]) => v > 0)
    .map(([currency, remaining]) => ({ window: `balance_${currency.toLowerCase()}`, unit: 'units', remaining }));
  if (usd === undefined && !others.length) invalid();
  return usd === undefined || (usd === 0 && others.length) ? others : [balance(usd), ...others];
}

const PERIODS = ['daily', 'weekly', 'monthly'];

/** OpenRouter: the cap of this key (not the account's credit). With a reset it is a period window, without one a balance. */
function openrouter(body: Json): ReaderReading[] {
  const data = record(body['data']);
  const budget = data['effective_budget'] ? record(data['effective_budget']) : undefined;
  const cap = budget ? budget['limit_usd'] : data['limit'];
  if (cap === null) return [];
  // `limit` absent altogether is not "no cap": the answer is not the documented one.
  const limit = money(cap);
  if (limit <= 0) return [];
  const remaining = left(budget ? budget['remaining_usd'] : data['limit_remaining']);
  const reset = budget ? budget['reset_interval'] : data['limit_reset'];
  const period = PERIODS.find(p => p === reset);
  if (!period) return [{ window: 'balance', unit: 'usd', limit, remaining }];
  const resetsAt = budget?.['resets_at'];
  return [{ window: period, unit: 'usd', limit, used: Math.max(0, +(limit - remaining).toFixed(6)), ...(typeof resetsAt === 'string' ? { resetsAt } : {}) }];
}

const moonshot = (body: Json) => (body['code'] === 0 ? [balance(left(record(body['data'])['available_balance']))] : invalid());
const siliconflow = (body: Json) => (body['code'] === 20000 ? [balance(left(record(body['data'])['totalBalance']))] : invalid());

const KEY_SOURCES: Record<string, { url: string; parse: (body: Json) => ReaderReading[] }> = {
  'api.deepseek.com': { url: 'https://api.deepseek.com/user/balance', parse: deepseek },
  'openrouter.ai': { url: 'https://openrouter.ai/api/v1/key', parse: openrouter },
  'api.moonshot.ai': { url: 'https://api.moonshot.ai/v1/users/me/balance', parse: moonshot },
  'api.siliconflow.com': { url: 'https://api.siliconflow.com/v1/user/info', parse: siliconflow },
};

function keySource(connection: ProviderConnection) {
  try {
    const url = new URL(connectionEndpoint(connection) ?? '');
    return url.protocol === 'https:' && Object.hasOwn(KEY_SOURCES, url.host) ? KEY_SOURCES[url.host] : undefined;
  } catch {
    return undefined;
  }
}

const apiKeyReader: QuotaReader = {
  supports: connection => !!connection.credentials?.['apiKey'] && connection.providerId !== 'openai-oauth' && !!keySource(connection),
  async read(connection, signal) {
    const source = keySource(connection)!;
    return source.parse(await getJson(source.url, { Authorization: `Bearer ${String(connection.credentials['apiKey'])}` }, signal));
  },
};

/** Only the login's own messages go to the log of a token refresh; they carry no token. */
const authLog = { info() {}, warn() {} } as unknown as FastifyBaseLogger;

/** The window of the ChatGPT usage answer under Routerly's key: up to 6 hours is the session, 6 days or more the week. */
function chatgptWindow(raw: unknown): ReaderReading[] {
  if (raw === null || raw === undefined) return [];
  const w = record(raw);
  const seconds = money(w['limit_window_seconds']);
  const window = seconds > 0 && seconds <= 6 * 3600 ? 'unified-5h' : seconds >= 6 * 86_400 ? 'unified-7d' : undefined;
  if (!window) return [];
  const resetsAt = new Date(money(w['reset_at']) * 1000);
  if (Number.isNaN(resetsAt.getTime())) invalid();
  return [{ window, unit: 'percent', limit: 100, used: left(w['used_percent']), resetsAt: resetsAt.toISOString() }];
}

/** ChatGPT account (openai-oauth): the usage endpoint of the official client, not documented by OpenAI. */
const chatgptReader: QuotaReader = {
  supports: connection => connection.providerId === 'openai-oauth',
  async read(connection, signal) {
    const c = connection.credentials as Record<string, unknown>;
    const model = { connectionId: connection.id, authFilePath: c['authFilePath'], oauthEnc: c['oauthEnc'], refreshEnc: c['refreshEnc'] };
    const { accessToken, accountId } = await resolveOpenAICodexAuth(model as unknown as ModelConfig, authLog)
      .catch(() => { throw new QuotaReadError('auth'); });
    const body = await getJson('https://chatgpt.com/backend-api/wham/usage',
      { Authorization: `Bearer ${accessToken}`, originator: 'codex_cli_rs', ...(accountId ? { 'chatgpt-account-id': accountId } : {}) }, signal);
    const limits = record(body['rate_limit']);
    return [...chatgptWindow(limits['primary_window']), ...chatgptWindow(limits['secondary_window'])];
  },
};

export const balanceReaders: QuotaReader[] = [apiKeyReader, chatgptReader];
