// Sends Claude Code-like requests (/v1/messages, thinking enabled, tools) for the ROUT-1048 checks.
// Usage: node drive.mjs first     -> 1 fresh tool_use, 2 replayed, 3 missing reasoning, 4 retry on 400, 6 quota fallback
//        node drive.mjs restart   -> 5 same history as 2, to run after restarting the service
// Each line: step, HTTP status, start of the answer. Then `node trace.mjs` lists the trace entries per call.
import fs from 'node:fs';

const STATE = process.env.STATE ?? '/tmp/rout1048-e2e.json';
const TURN = STATE.replace(/\.json$/, '') + '-turn.json';
const s = JSON.parse(fs.readFileSync(STATE, 'utf8'));
const tools = [{ name: 'ls', description: 'list files', input_schema: { type: 'object', properties: {} } }];
const send = async (step, messages, token = s.ds.token) => {
  const r = await fetch(s.url + '/v1/messages', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-api-key': token, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: 'auto', max_tokens: 2000, thinking: { type: 'enabled', budget_tokens: 1024 }, tools, messages }),
  });
  const body = await r.json();
  console.log(step, r.status, JSON.stringify(body.content ?? body).slice(0, 120));
  return body;
};
const withResult = (content) => {
  const tu = content.find((c) => c.type === 'tool_use');
  return [{ role: 'user', content: 'list files' }, { role: 'assistant', content }, { role: 'user', content: [{ type: 'tool_result', tool_use_id: tu.id, content: 'a.txt' }] }];
};

if (process.argv[2] === 'restart') {
  await send('5-after-restart', withResult(JSON.parse(fs.readFileSync(TURN, 'utf8'))));
} else {
  const first = await send('1-fresh', [{ role: 'user', content: 'list files' }]);
  fs.writeFileSync(TURN, JSON.stringify(first.content));
  await send('2-replayed', withResult(first.content));
  await send('3-missing', withResult([{ type: 'tool_use', id: 'toolu_unknown', name: 'ls', input: {} }]));
  await send('4-retry', [{ role: 'user', content: 'hi' }, { role: 'assistant', content: 'hello from another model' }, { role: 'user', content: 'thanks' }]);
  await send('6-quota-fallback', [{ role: 'user', content: 'hi' }], s.quota.token);
}
