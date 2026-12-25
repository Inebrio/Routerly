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
| `mock-unified` | Anthropic Messages only: success plus the subscription headers `anthropic-ratelimit-unified-5h-*` (42%, reset in 2 hours) and `-7d-*` (18%, reset in 3 days). `POST /__mock/unified` changes them, see below |
| `mock-unified-429` | Anthropic Messages only: `429` with `unified-status: rejected`, `representative-claim: five_hour`, 5-hour window rejected, reset in 10 minutes, no `Retry-After` |
| `mock-ratelimit` | Anthropic Messages only: success plus the per-minute API headers `anthropic-ratelimit-requests-*` (38 of 50 left) and `-tokens-*` (38,500 of 40,000 left), reset in 60 s |
| `mock-refuse` | Content-policy refusal as a `400` error with code `content_filter` (Azure, Vertex and Anthropic Messages) |
| `mock-refusal` | Refusal as a `200` answer: `finish_reason: content_filter`, no content, stream and non-stream (Azure and Vertex only) |
| `mock-refusal-late` | Stream only: one content chunk, then `finish_reason: content_filter` (Azure and Vertex only) |
| anything else | 401, so a real key never passes by accident |

Ollama Cloud (`ollama-cloud`, `--endpoint http://127.0.0.1:4010/v1`, key `mock-ok`) uses the same credential rules: the key goes as `Authorization: Bearer`, chat answers at `/v1/chat/completions` (stream and non-stream) and embeddings at `/api/embed`. A missing key is a 401.

`openai-oauth` accepts a static token only when it is shaped like a JWT (three parts separated by dots), so the mode goes in the first part: `mock-429.mock.jwt`. A value with another shape is read as the path of a Codex auth file.

`POST /__mock/unified {"pct5h": 0.55, "resetInSec": 240, "reject": false}` (ROUT-1091) drives what `mock-unified` declares, to test the [connection quota alerts](../reference/quota-sources.md#quota-alerts) with the real service. Every field is optional: `pct5h` (0 to 1) is the 5-hour utilization; `resetInSec` (integer above 0) fixes the 5-hour reset instant once, at the POST, so every later answer belongs to the same window until another `resetInSec` (a new period); `reject: true` answers `429` with the 5-hour window rejected and that same reset, so the connection pauses until it. The 7-day window is fixed at the first POST too. A value out of range or of the wrong type answers `400` and leaves the state as it was. `GET /__mock/unified` returns the state (`{}` before any POST, when `mock-unified` keeps the answers in the table). `mock-unified-429` is not affected.

`POST /__mock/reply {"model": "judge", "content": "{\"reason\": \"cut", "finishReason": "length"}` (RLY-614) programs the answer of the OpenAI-shaped chat routes (Azure, Vertex, Ollama Cloud) for that model name, stream and non-stream, to test how Routerly reads a judge that answers badly. `finishReason` is `stop` when absent; only successful calls use it. `GET /__mock/reply` shows the programmed answers, `DELETE` clears them, a body with a missing or non-string field answers `400`.

The mock also answers the OpenAI paths Routerly forwards as they are (RLY-636): `/v1/completions`, `/v1/embeddings`, `/v1/rerank`, `/v1/moderations`, `/v1/responses/compact`, `/v1/images/generations|edits|variations`, `/v1/audio/speech|transcriptions|translations` and `/v1/files`, with fixed answers. Connect it with `--provider-id openai --endpoint http://127.0.0.1:4010/v1`. The request header `x-mock-text` sets the text of the answer (with `n` above 1, of every choice but the first) and `x-mock-content-type` the content type it answers with. Every entry of `GET /__mock/requests` carries `bodyBytes` and `bodySha256` of the body as received, to compare what left the gateway byte for byte.

The credential is the `x-api-key` or bearer token (Anthropic), the bearer token (Codex), the `sessionKey` (claude.ai), access token (chatgpt.com), `api-key` (Azure), AWS access key id (Bedrock) or bearer token (Vertex). `GET /__mock/requests` lists the requests received (secrets masked, with the response `status`), `DELETE` clears them.

## What a mock proves — and what it does not

It proves the adapter → proxy → client path: request shape, stream and non-stream, error mapping, interrupted streams. The Anthropic and Codex routes answer only the calls of the lanes (`POST /v1/messages`, `POST /backend-api/codex/responses`). It does not prove that a real credential or session is valid, nor Cloudflare or other anti-bot defences, nor the Google service-account token exchange (use an access token as the Vertex API key). Shapes come from the current AWS and Azure documentation; claude.ai and chatgpt.com have no public specification, so their mocks replicate what the adapters send and parse.

In UAT a case run only on the mock is recorded as **PASS (mock)** (UAT-04-47, UAT-04-48). It never turns the real-provider cases (UAT-04-23, 04-24, 04-26) into PASS.
