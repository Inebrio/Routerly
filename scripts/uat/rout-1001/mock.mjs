// Mock OpenAI-compatible upstream for the ROUT-1001 checks. Under /cool/ it always answers 429 with
// retry-after 90 (the model goes into cooldown); elsewhere a normal completion.
// Usage: node mock.mjs <port>   (requests logged to $MOCK_LOG, default /tmp/rout1001-mock.jsonl)
import http from 'node:http';
import fs from 'node:fs';

const log = process.env.MOCK_LOG ?? '/tmp/rout1001-mock.jsonl';
http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), url: req.url, model: body.model }) + '\n');
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/cool/')) {
      res.statusCode = 429;
      res.setHeader('retry-after', '90');
      return res.end(JSON.stringify({ error: { message: 'mock rate limit', type: 'rate_limit_error' } }));
    }
    res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
  });
}).listen(Number(process.argv[2] ?? 47831), '127.0.0.1');
