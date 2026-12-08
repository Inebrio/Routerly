# Provider mocks

Official mocks of the providers that cannot be tested with a real credential on the dev-box or the UAT box: claude.ai (`anthropic-web`), chatgpt.com (`openai-web`), Azure OpenAI, AWS Bedrock, Google Vertex AI, the Anthropic Messages API (`anthropic`, `anthropic-oauth`) and the Codex backend (`openai-oauth`). They live in `tools/provider-mocks/` (Node, no dependencies) and are used by the automated tests (`test/provider-mocks.test.ts`) and by UAT.

## Start

```bash
npm run provider-mocks                    # http://127.0.0.1:4010
npm run provider-mocks -- --port 4020 --host 0.0.0.0
```

One server answers every provider (the paths do not collide). Create a connection per provider with `--endpoint <mock url>`:

```bash
routerly connections add --provider-id anthropic-web --label claude-mock --api-key mock-ok --endpoint http://127.0.0.1:4010
routerly connections add --provider-id ollama-cloud --label ollama-cloud-mock --api-key mock-ok --endpoint http://127.0.0.1:4010/v1
routerly connections add --provider-id anthropic --label anthropic-mock --api-key mock-ok --endpoint http://127.0.0.1:4010
routerly connections add --provider-id anthropic-oauth --label claude-sub-mock --api-key mock-ok --endpoint http://127.0.0.1:4010
routerly connections add --provider-id openai-oauth --label codex-mock --credentials-json '{"oauthPlain":"mock-ok.mock.jwt"}' --endpoint http://127.0.0.1:4010
routerly connections add --provider-id bedrock --label bedrock-mock --aws-access-key-id mock-ok --aws-secret-access-key s --aws-region eu-west-1 --endpoint http://127.0.0.1:4010
```


## Behaviour is chosen by the credential

| Credential contains | Result |
|---|---|
| `mock-ok` (any `mock-*`) | Success, reply «Hello from the provider mock» (stream and non-stream) |
| `mock-429` | Rate limit, `Retry-After: 30` |
| `mock-403` | Forbidden (Cloudflare challenge page for chatgpt.com, AccessDenied for Bedrock) |
| `mock-401` | Unauthorized |
| `mock-500` | Server error |
| `mock-503` | Service unavailable, `Retry-After: 30` |
| `mock-cut` | Stream interrupted after the first chunk |
| `mock-cache` | Anthropic Messages only: usage of a simulated prompt cache (per model, 5 minutes) and, when the request offers a `Glob`, `Grep` or `Read` tool, two tool calls before the final text. `POST /__mock/clock {"advanceMs": n}` moves the cache clock forward; `GET /__mock/cache?since=<n>` answers the requests served and the cached-prefix violations (rewritten prefix, model switch) among those from position n. Used by the [cache bench](cache-bench.md) |
| `mock-quota` | Success plus provider quota headers (`x-ratelimit-*-requests`: 25 of 100 left, reset in 1h). Azure only; proves the «provider» source of a model limit with `providerWindow: requests` |
| `mock-refuse` | Content-policy refusal as a `400` error with code `content_filter` (Azure, Vertex and Anthropic Messages) |
| `mock-refusal` | Refusal as a `200` answer: `finish_reason: content_filter`, no content, stream and non-stream (Azure and Vertex only) |
| `mock-refusal-late` | Stream only: one content chunk, then `finish_reason: content_filter` (Azure and Vertex only) |
| anything else | 401, so a real key never passes by accident |

Ollama Cloud (`ollama-cloud`, `--endpoint http://127.0.0.1:4010/v1`, key `mock-ok`) uses the same credential rules: the key goes as `Authorization: Bearer`, chat answers at `/v1/chat/completions` (stream and non-stream) and embeddings at `/api/embed`. A missing key is a 401.

`openai-oauth` accepts a static token only when it is shaped like a JWT (three parts separated by dots), so the mode goes in the first part: `mock-429.mock.jwt`. A value with another shape is read as the path of a Codex auth file.

The credential is the `x-api-key` or bearer token (Anthropic), the bearer token (Codex), the `sessionKey` (claude.ai), access token (chatgpt.com), `api-key` (Azure), AWS access key id (Bedrock) or bearer token (Vertex). `GET /__mock/requests` lists the requests received (secrets masked, with the response `status`), `DELETE` clears them.

## What a mock proves — and what it does not

It proves the adapter → proxy → client path: request shape, stream and non-stream, error mapping, interrupted streams. The Anthropic and Codex routes answer only the calls of the lanes (`POST /v1/messages`, `POST /backend-api/codex/responses`). It does not prove that a real credential or session is valid, nor Cloudflare or other anti-bot defences, nor the Google service-account token exchange (use an access token as the Vertex API key). Shapes come from the current AWS and Azure documentation; claude.ai and chatgpt.com have no public specification, so their mocks replicate what the adapters send and parse.

In UAT a case run only on the mock is recorded as **PASS (mock)** (UAT-04-47, UAT-04-48). It never turns the real-provider cases (UAT-04-23, 04-24, 04-26) into PASS.
