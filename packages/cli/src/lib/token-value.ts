import type { Command } from 'commander';

/** --token / --token-stdin of `router token create` and `experiments token create` (ROUT-1314). */
export interface TokenValueOpts { token?: string; tokenStdin?: boolean }

export const addTokenValueOptions = (c: Command): Command => c
  .option('--token <value>', 'Use this value instead of a generated one (sk-rt-...). It stays in the shell history: prefer --token-stdin')
  .option('--token-stdin', 'Read the token value from the first line of standard input');

/** The manual value to send, or undefined to let the service generate one. Throws on a usage error. */
export async function readTokenValue(opts: TokenValueOpts, stdin: NodeJS.ReadStream = process.stdin): Promise<string | undefined> {
  if (opts.token !== undefined && opts.tokenStdin) throw new Error('--token and --token-stdin cannot be used together.');
  if (opts.token !== undefined) return opts.token;
  if (!opts.tokenStdin) return undefined;
  if (stdin.isTTY) throw new Error('--token-stdin reads standard input: pipe the value in (e.g. printf %s "$TOKEN" | routerly ...).');
  let out = '';
  for await (const chunk of stdin) out += chunk;
  const value = out.split(/\r?\n/)[0]!.trim();
  if (!value) throw new Error('--token-stdin: standard input is empty.');
  return value;
}

/** `<code>: <message>` when the API gave a code (token_taken, token_too_short...), else the message. */
export const errorText = (err: unknown): string => {
  const { message, code } = err as Error & { code?: string };
  return code ? `${code}: ${message}` : message;
};
