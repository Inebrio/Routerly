import { readCacheUsage, promptTokensDetails } from '../../lib/cache-usage.js';
import { createHmac, createHash } from 'node:crypto';
import type {
  ChatCompletionRequest,
  ChatCompletionResponse,
  ModelConfig,
  StreamChunk,
  MessagesRequest,
  MessagesResponse,
} from '@routerly/shared';
import type { ProviderAdapter } from './types.js';
import type { CallOptions } from './passthrough.js';
import { developerAsSystem, upstreamError } from './passthrough.js';
import { jsonInstruction, wantsJson, stripJsonFence, JsonFenceStripper } from './json-fence.js';
import { openAIToAnthropicResponse } from './messages-compat.js';

// ── AWS Signature V4 ──────────────────────────────────────────────────────────

function hmacSha256(key: Buffer | string, data: string): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

function sha256hex(data: string): string {
  return createHash('sha256').update(data).digest('hex');
}

function getSignatureKey(secret: string, date: string, region: string, service: string): Buffer {
  const kDate    = hmacSha256('AWS4' + secret, date);
  const kRegion  = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, service);
  return hmacSha256(kService, 'aws4_request');
}

/** Bedrock stopReason -> chat finish_reason; guardrail stops are refusals. */
function bedrockFinish(r: unknown): 'stop' | 'length' | 'tool_calls' | 'content_filter' {
  if (r === 'guardrail_intervened' || r === 'content_filtered') return 'content_filter'
  if (r === 'tool_use') return 'tool_calls'
  // Anything else (max_tokens, context window, a reason not listed) reads as cut short.
  return r === 'end_turn' || r === 'stop_sequence' ? 'stop' : 'length'
}

export function signRequest(opts: {
  method: string;
  url: string;
  body: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
}): Record<string, string> {
  const url = new URL(opts.url);
  const now = new Date();
  const amzDate  = now.toISOString().replace(/[:-]|\.\d{3}/g, '').slice(0, 15) + 'Z';
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256hex(opts.body);

  const headers: Record<string, string> = {
    'content-type':           'application/json',
    'host':                   url.host,
    'x-amz-date':             amzDate,
    'x-amz-content-sha256':   payloadHash,
  };
  if (opts.sessionToken) headers['x-amz-security-token'] = opts.sessionToken;

  const headerKeys        = Object.keys(headers).sort();
  const canonicalHeaders  = headerKeys.map(k => `${k}:${headers[k]}`).join('\n') + '\n';
  const signedHeaders     = headerKeys.join(';');
  const canonicalRequest  = [opts.method, url.pathname, '', canonicalHeaders, signedHeaders, payloadHash].join('\n');

  const credentialScope = `${dateStamp}/${opts.region}/bedrock/aws4_request`;
  const stringToSign    = ['AWS4-HMAC-SHA256', amzDate, credentialScope, sha256hex(canonicalRequest)].join('\n');
  const sigKey          = getSignatureKey(opts.secretAccessKey, dateStamp, opts.region, 'bedrock');
  const signature       = createHmac('sha256', sigKey).update(stringToSign).digest('hex');

  headers['authorization'] =
    `AWS4-HMAC-SHA256 Credential=${opts.accessKeyId}/${credentialScope},SignedHeaders=${signedHeaders},Signature=${signature}`;

  return headers;
}

// ── Message format conversion ─────────────────────────────────────────────────

/** Converse reports the cached input apart from `inputTokens`: the prompt count includes it, as in every other lane (ROUT-1135). */
function bedrockUsage(raw: unknown): NonNullable<ChatCompletionResponse['usage']> {
  const u = (raw ?? {}) as { inputTokens?: number; outputTokens?: number };
  const cache = readCacheUsage(u);
  const input = (u.inputTokens ?? 0) + (cache.cachedInputTokens ?? 0) + (cache.cacheCreationInputTokens ?? 0);
  const output = u.outputTokens ?? 0;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output, ...promptTokensDetails(cache) };
}

interface BedrockMessage { role: string; content: Array<{ type: string; text: string }> }

function toBedrockMessages(input: ChatCompletionRequest['messages'], jsonText?: string): {
  system: Array<{ text: string }> | undefined;
  messages: BedrockMessage[];
} {
  const messages = developerAsSystem(input);
  const systemParts = messages.filter(m => m.role === 'system');
  let system = systemParts.length
    ? systemParts.map(m => ({ text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }))
    : undefined;

  if (jsonText) (system ??= []).push({ text: jsonText });

  const conv: BedrockMessage[] = messages
    .filter(m => m.role !== 'system')
    .map(m => ({
      role: m.role as string,
      content: [{ type: 'text', text: typeof m.content === 'string' ? m.content : JSON.stringify(m.content) }],
    }));

  return { system, messages: conv };
}

function getUpstreamModelId(model: ModelConfig): string {
  if (model.upstreamModelId) return model.upstreamModelId;
  // e.g. 'bedrock/anthropic.claude-3-5-sonnet-20241022-v2:0' → the part after first slash
  if (model.id.includes('/')) return model.id.split('/').slice(1).join('/');
  return model.id;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
const rfOf = (request: ChatCompletionRequest) => (request as any).response_format;
/** Converse has no uniform JSON mode: ask in the system prompt, then strip any fence from the reply. */
const jsonText = (request: ChatCompletionRequest): string | undefined => wantsJson(rfOf(request)) ? jsonInstruction(rfOf(request)) : undefined;

// ── Adapter ───────────────────────────────────────────────────────────────────

export class BedrockAdapter implements ProviderAdapter {
  private buildUrl(model: ModelConfig, stream: boolean): string {
    const region  = model.awsRegion ?? 'us-east-1';
    const modelId = getUpstreamModelId(model);
    const suffix  = stream ? 'converse-stream' : 'converse';
    const base    = model.endpoint?.replace(/\/$/, '') || `https://bedrock-runtime.${region}.amazonaws.com`;
    return `${base}/model/${encodeURIComponent(modelId)}/${suffix}`;
  }

  private auth(model: ModelConfig, url: string, body: string): Record<string, string> {
    const sigOpts: Parameters<typeof signRequest>[0] = {
      method:          'POST',
      url,
      body,
      accessKeyId:     model.awsAccessKeyId     ?? '',
      secretAccessKey: model.awsSecretAccessKey  ?? '',
      region:          model.awsRegion           ?? 'us-east-1',
    };
    if (model.awsSessionToken) sigOpts.sessionToken = model.awsSessionToken;
    return signRequest(sigOpts);
  }

  async chatCompletion(request: ChatCompletionRequest, model: ModelConfig, opts?: CallOptions): Promise<ChatCompletionResponse> {
    const { system, messages } = toBedrockMessages(request.messages, jsonText(request));
    const maxTokens = request.max_completion_tokens ?? request.max_tokens ?? 4096;
    const bedrockBody: Record<string, unknown> = { messages };
    if (system)     bedrockBody['system']    = system;
    if (maxTokens)  bedrockBody['inferenceConfig'] = { maxTokens };

    const bodyStr = JSON.stringify(bedrockBody);
    const url     = this.buildUrl(model, false);
    const headers = this.auth(model, url, bodyStr);

    const timeout = AbortSignal.timeout(model.timeout ?? 60000);
    const resp = await fetch(url, { method: 'POST', headers, body: bodyStr, signal: opts?.signal ? AbortSignal.any([timeout, opts.signal]) : timeout });
    if (!resp.ok) {
      throw await upstreamError(resp, 'bedrock');
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
    const data = await resp.json() as any;

    // Converse API response → OpenAI format
    const text = (data.output?.message?.content ?? [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      .filter((b: any) => b.type === 'text' || b.text)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- untyped provider/SDK payload
      .map((b: any) => b.text ?? '')
      .join('');

    const modelId = getUpstreamModelId(model);
    return {
      id:      `chatcmpl-${Date.now()}`,
      object:  'chat.completion',
      created: Math.floor(Date.now() / 1000),
      model:   modelId,
      choices: [{
        index:         0,
        message:       { role: 'assistant', content: wantsJson(rfOf(request)) ? stripJsonFence(text) : text },
        finish_reason: bedrockFinish(data.stopReason),
      }],
      usage: bedrockUsage(data.usage),
    };
  }

  async *streamCompletion(request: ChatCompletionRequest, model: ModelConfig): AsyncIterable<StreamChunk> {
    const { system, messages } = toBedrockMessages(request.messages, jsonText(request));
    const maxTokens = request.max_completion_tokens ?? request.max_tokens ?? 4096;
    const bedrockBody: Record<string, unknown> = { messages };
    if (system)    bedrockBody['system']          = system;
    if (maxTokens) bedrockBody['inferenceConfig'] = { maxTokens };

    const bodyStr = JSON.stringify(bedrockBody);
    const url     = this.buildUrl(model, true);
    const headers = this.auth(model, url, bodyStr);

    const resp = await fetch(url, { method: 'POST', headers, body: bodyStr });
    if (!resp.ok) {
      throw await upstreamError(resp, 'bedrock');
    }
    if (!resp.body) throw new Error('Bedrock stream: response body is null');

    const id      = `chatcmpl-${Date.now()}`;
    const created = Math.floor(Date.now() / 1000);
    const modelId = getUpstreamModelId(model);
    const reader  = resp.body.getReader();
    let buf       = Buffer.alloc(0);

    // Parse Amazon Event Stream binary frames
    // Frame layout: totalLen(4) headersLen(4) preludeCRC(4) headers payload msgCRC(4)
    const parseHeaders = (raw: Buffer): Record<string, string> => {
      const out: Record<string, string> = {};
      let pos = 0;
      while (pos < raw.length) {
        const nameLen = raw[pos++]!;
        const name    = raw.subarray(pos, pos + nameLen).toString('utf-8'); pos += nameLen;
        const vtype   = raw[pos++]!;
        if (vtype === 7) { // string
          const vlen = raw.readUInt16BE(pos); pos += 2;
          out[name]  = raw.subarray(pos, pos + vlen).toString('utf-8'); pos += vlen;
        }
      }
      return out;
    };

    const stripper = wantsJson(rfOf(request)) ? new JsonFenceStripper() : null;
    const chunk = (delta: Record<string, unknown>, finish: string | null) => ({
      id, object: 'chat.completion.chunk', created, model: modelId,
      choices: [{ index: 0, delta, finish_reason: finish }],
    } as unknown as StreamChunk);

    // `messageStop` precedes `metadata`, which carries the usage: the closing chunk waits for it.
    let finish: string | undefined;

    outer: while (true) {
      const { done, value } = await reader.read();
      if (value) buf = Buffer.concat([buf, Buffer.from(value)]);

      while (buf.length >= 12) {
        const totalLen = buf.readUInt32BE(0);
        if (buf.length < totalLen) break;

        const frame      = buf.subarray(0, totalLen);
        buf              = buf.subarray(totalLen);
        const headersLen = frame.readUInt32BE(4);
        // offset 8 = prelude CRC (skip verification)
        const msgHeaders = parseHeaders(frame.subarray(12, 12 + headersLen));
        const eventType  = msgHeaders[':event-type'];
        if (!eventType) continue;

        const payloadEnd = totalLen - 4; // last 4 bytes = message CRC
        const payload    = JSON.parse(frame.subarray(12 + headersLen, payloadEnd).toString('utf-8')) as Record<string, unknown>;

        if (eventType === 'contentBlockDelta') {
          const delta = payload['delta'] as Record<string, unknown> | undefined;
          const text  = (delta?.['text'] as string | undefined) ?? '';
          const out = stripper ? stripper.push(text) : text;
          if (out) yield chunk({ content: out }, null);
        } else if (eventType === 'messageStop') {
          const tail = stripper?.end();
          if (tail) yield chunk({ content: tail }, null);
          finish = bedrockFinish(payload['stopReason']);
        } else if (eventType === 'metadata' && payload['usage']) {
          yield { ...chunk({}, finish ?? null), usage: bedrockUsage(payload['usage']) } as StreamChunk;
          finish = undefined;
        }
      }

      if (done) break outer;
    }
    if (finish) yield chunk({}, finish);
  }

  async messages(request: MessagesRequest, model: ModelConfig): Promise<MessagesResponse> {
    // Reuse chatCompletion path by converting to OpenAI format inline
    const messages = request.messages.map(m => ({
      role: m.role,
      content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content),
    }));
    const req = {
      messages: request.system
        ? [{ role: 'system' as const, content: request.system }, ...messages]
        : messages,
      max_tokens: request.max_tokens,
    } as ChatCompletionRequest;

    const resp = await this.chatCompletion(req, model);
    return openAIToAnthropicResponse(resp, getUpstreamModelId(model));
  }
}
