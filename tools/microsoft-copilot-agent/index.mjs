// Microsoft 365 Copilot custom engine agent: receives a Copilot message and
// answers with a Routerly router, streaming. See README.md for setup.
import { AgentApplication } from '@microsoft/agents-hosting';
import { startServer } from '@microsoft/agents-hosting-express';
import { relayChat, RelayError } from './relay.mjs';

const APP_ID_VAR = 'CONNECTIONS__SERVICE_CONNECTION__SETTINGS__CLIENTID';
const DEFAULT_MODEL = 'routerly/ada';

/** Validates the environment once, before anything listens. Throws with the reason. */
export function readConfig(env) {
  const missing = ['ROUTERLY_BASE_URL', 'ROUTERLY_TOKEN'].filter((name) => !env[name]);
  if (missing.length > 0) throw new Error(`Missing ${missing.join(', ')}. See .env.example.`);
  const baseUrl = env.ROUTERLY_BASE_URL.replace(/\/$/, '');
  if (!/^https?:\/\//.test(baseUrl)) throw new Error('ROUTERLY_BASE_URL must start with http:// or https://.');
  const allowAnonymous = env.ALLOW_ANONYMOUS === '1';
  // Without an Entra app id the agent would accept any caller and spend the
  // token. Only the local Playground may run that way, and only on loopback.
  if (!env[APP_ID_VAR] && !allowAnonymous) {
    throw new Error(`${APP_ID_VAR} is empty. Set the Entra app id, or ALLOW_ANONYMOUS=1 for local tests only.`);
  }
  return {
    baseUrl,
    token: env.ROUTERLY_TOKEN,
    model: env.ROUTERLY_MODEL || DEFAULT_MODEL,
    port: Number(env.PORT || 3978),
    allowAnonymous,
  };
}

const isLoopback = (address) => address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';

/** Refuses every caller that is not on this machine. Used only with ALLOW_ANONYMOUS. */
export function loopbackOnly(server) {
  server.use((req, res, next) => (isLoopback(req.socket.remoteAddress) ? next() : res.status(403).end()));
}

// Turns are kept in memory: a restart forgets every conversation.
const histories = new Map(); // conversation id -> [{ role, content }] of complete turns only
const queues = new Map(); // conversation id -> promise of the turn in progress

/** Runs turns of one conversation one at a time, so only one stream is open per conversation. */
function enqueue(key, task) {
  const run = (queues.get(key) ?? Promise.resolve()).then(task, task);
  queues.set(key, run);
  run.finally(() => {
    if (queues.get(key) === run) queues.delete(key);
  }).catch(() => {});
  return run;
}

/** Removes the Teams mention tags and the surrounding spaces from a message. */
export function userText(activity) {
  return (activity.text ?? '').replace(/<at>[^<]*<\/at>/g, '').trim();
}

export function createAgent(config) {
  const app = new AgentApplication();

  async function answer(context) {
    const key = context.activity.conversation?.id ?? 'default';
    const text = userText(context.activity);
    const stream = context.streamingResponse;

    if (text === '/reset') {
      histories.delete(key);
      await context.sendActivity('Conversation reset. Your next message starts a new conversation.');
      return;
    }
    if (!text) {
      await context.sendActivity('This message has no text. Attachments are not sent to Routerly.');
      return;
    }

    const messages = [...(histories.get(key) ?? []), { role: 'user', content: text }];
    stream.queueInformativeUpdate('Routerly is working on it...');
    try {
      const result = await relayChat({
        baseUrl: config.baseUrl,
        token: config.token,
        model: config.model,
        messages,
        onDelta: (delta) => stream.queueTextChunk(delta),
      });
      if (result.text.length === 0) stream.queueTextChunk('Routerly returned an empty answer.');
      if (!result.complete) {
        stream.queueTextChunk(`\n\nIncomplete answer: ${result.reason} Send your message again.`);
      } else {
        histories.set(key, [...messages, { role: 'assistant', content: result.text }]);
      }
    } catch (err) {
      const message = err instanceof RelayError ? err.message : 'Unexpected error. Check the agent log.';
      console.error(`turn failed: ${err instanceof RelayError ? err.code : err?.name}`);
      stream.queueTextChunk(message);
    }
    await stream.endStream();
  }

  app.onActivity('message', (context) => enqueue(context.activity.conversation?.id ?? 'default', () => answer(context)));
  return app;
}

async function main() {
  let config;
  try {
    config = readConfig(process.env);
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
  const app = createAgent(config);
  console.log(`Routerly Copilot agent: model ${config.model}, endpoint ${config.baseUrl}`);
  startServer(app, {
    port: config.port,
    beforeListen: config.allowAnonymous ? loopbackOnly : undefined,
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main();
}
