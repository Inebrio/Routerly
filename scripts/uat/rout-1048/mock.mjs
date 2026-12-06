// Mock DeepSeek upstream for the ROUT-1048 checks. Answers like the real API: 400
// "reasoning_content ... must be passed back" when thinking is on and an assistant turn lacks
// reasoning_content. Under /fail/ it always answers 500 (primary that breaks, to force a fallback).
// Usage: node mock.mjs <port>   (requests logged to $MOCK_LOG, default /tmp/rout1048-mock.jsonl)
import http from 'node:http';
import fs from 'node:fs';

const log = process.env.MOCK_LOG ?? '/tmp/rout1048-mock.jsonl';
http.createServer((req, res) => {
  let raw = '';
  req.on('data', (c) => { raw += c; });
  req.on('end', () => {
    const body = raw ? JSON.parse(raw) : {};
    const thinkingOn = body.thinking?.type !== 'disabled';
    const assistants = (body.messages ?? []).filter((m) => m.role === 'assistant');
    const missing = assistants.filter((m) => !m.reasoning_content).length;
    fs.appendFileSync(log, JSON.stringify({ at: new Date().toISOString(), url: req.url, model: body.model, thinking: body.thinking ?? null, reasoning_effort: body.reasoning_effort ?? null, assistants: assistants.length, missing }) + '\n');
    res.setHeader('content-type', 'application/json');
    if (req.url.startsWith('/fail/')) {
      res.statusCode = 500;
      return res.end(JSON.stringify({ error: { message: 'mock primary down', type: 'server_error' } }));
    }
    if (thinkingOn && missing > 0) {
      res.statusCode = 400;
      return res.end(JSON.stringify({ error: { message: 'The reasoning_content in the thinking mode must be passed back to the API.', type: 'invalid_request_error' } }));
    }
    const wantTool = (body.tools ?? []).length > 0 && !(body.messages ?? []).some((m) => m.role === 'tool');
    const message = wantTool
      ? { role: 'assistant', content: '', reasoning_content: thinkingOn ? 'I should list files.' : undefined, tool_calls: [{ id: 'call_' + Date.now(), type: 'function', function: { name: 'ls', arguments: '{}' } }] }
      : { role: 'assistant', content: 'done', reasoning_content: thinkingOn ? 'Wrap up.' : undefined };
    res.end(JSON.stringify({ id: 'mock', object: 'chat.completion', created: 1, model: body.model, choices: [{ index: 0, message, finish_reason: wantTool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } }));
  });
}).listen(Number(process.argv[2] ?? 47821), '127.0.0.1');
