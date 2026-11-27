# ROUT-588: security review of the MCP gateway

> **Update (ROUT-828, owner's decision of 26/11):** an MCP server no longer has security profiles or limits of its own. What this review says about them does not apply any more; limits exist on gateway secrets only.

Required by the owner before closing release 0.6.1. This document is the model of the threats, what stops each one, the test that proves it (unit/integration, in this repository) and the checks that must be repeated on the test box with evidence in `/opt/routerly/evidence/ROUT-588/`. Status of each line: **U** = proven by an automated test in the repository, **B** = to prove on the box in the Test phase.

## Surfaces

1. `/mcp` (Routerly's own tools, personal tokens). **Unchanged**; the union with external tools of the first version is removed.
2. `POST /mcp/gateways/:id` with a **secret**.
3. `POST /mcp/gateways/:id` **open** (no credential).
4. The **management API** (`/api/mcp-servers`, `/api/mcp-gateways`, `/api/mcp-catalog`) and its CLI and dashboard.

## Assets and who attacks

Assets: the systems behind the connected servers (their data and the actions of Write tools), services on the LAN and localhost reachable from Routerly, the upstream headers (credentials), the secrets, the call log. Actors: an MCP client with a valid secret; an MCP client without one; a user with only `mcpgw:read`; a user with `mcpgw:manage`; a malicious or compromised upstream server.

## Threats and controls

| # | Threat | Control | Proof |
|---|---|---|---|
| T1 | Call without credential or with a wrong, expired or revoked one | The hash of the secret is looked up on every request, no cache; expiry checked every request; one 401 body for every failure; 404 (same body) for unknown/disabled gateways | U `gateway/http.test.ts` (401 matrix, revocation, other gateway, disabled); B revoke then call then 401 on the box |
| T2 | A secret used beyond its scope | `offered()` intersects exposure, server switch and the secret's scope, for listing **and** calling | U `gateway.test.ts` (scope) |
| T3 | Tool off or not exposed is called by guessing the name | `tools/call` runs the same check as `tools/list` | U |
| T4 | Personal token without `mcpgw:use` reaches the gateway | Effective permissions = token scope ∩ owner's role; needs `mcpgw:use` | U `http.test.ts` |
| T5 | Open gateway chosen by accident | Never a default; API needs `confirmOpen: true` (422 otherwise); dashboard confirmation and fixed warning; audit `mcp-gateway:access` with a warning; calls logged as anonymous | U `mcp-gateways.test.ts`, `McpGatewayFormPage.test.tsx`, CLI test |
| T6 | SSRF to cloud metadata / link-local | **Accepted by decision of the owner (25/11, Q1)**: every address is allowed, 169.254.x.x and fe80::/10 included. On a cloud host `mcpgw:manage` can point a server at the instance metadata service. Mitigations: the URL is set only by `mcpgw:manage` (never by the client), only `http`/`https`, redirects never followed, audit of who set which URL | U `mcp-servers.test.ts` (link-local, LAN and localhost accepted, `ftp://` refused); documented |
| T7 | Reaching internal services on LAN/localhost through the gateway | **Accepted by decision of the owner** (always allowed). Exposure: `mcpgw:manage` can make Routerly reach any internal service; an open gateway lets anyone call such tools. Mitigations: tools off by default, URL fixed by the admin, no client headers forwarded, audit of who set which URL, open mode confirmed and marked anonymous, limits and concurrency | Documented in `docs/concepts/mcp-gateway.md` |
| T8 | Secret or header value leaking | Secrets: returned once, stored as SHA-256; audit carries name and id only; activity never holds arguments, results, headers or secret values; API views have no hash; headers encrypted at rest and never returned | U (API tests: value absent from list, from the stored file and from the audit calls; activity test); B grep of the box files and logs |
| T9 | Hostile arguments | Schema validation (Ajv), 100 KB cap, regex and injection checks of the security profile | U |
| T10 | Hostile or oversized result | Response cap per server; regex rules on the result text; the result is returned as tool content only. PII policies do not apply to MCP (owner, 25/11, Q3): arguments and results pass in clear | U |
| T11 | Prompt-injection in results of tools | **Not checked**, by decision of the owner (25/11, Q2): `detectInjection` applies to arguments only | Documented |
| T12 | Exhaustion | Calls limits on server and secret; 10 in flight per server; timeout | U (limits); known overshoot by in-flight calls |
| T13 | Management by a user without the permission | Every route checks the permission; UI hides or locks the controls | U (403 matrix, form locks); B four roles in API and UI |
| T14 | Deleted security profile makes calls unchecked | The call is blocked with the reason (prudent) | U |
| T15 | Data migration enables something | Migration drops `allowPrivateNetwork`, creates no gateway, none open; idempotent, with backup | U `migrate.test.ts` |

## Residual risks and decisions needing the owner

Decisions of the owner (25/11):
- **Q1**: no address is refused, link-local and metadata included (T6 accepted).
- **Q2**: no injection detection on tool results (T11 accepted).
- **Q3**: PII policies do not apply to MCP calls; data pass in clear.
- **Q4**: GitHub stays out of the catalog until a test key is provided.
- Counter of calls limit: overshoot by calls in flight; the activity file is re-read per call (QUALITY-DEBT).
- `lastUsedAt` of a secret and of a personal token is refreshed at most once a minute.

## To repeat on the box (Test phase)

1. Four roles (Admin, Operator, Viewer, a custom role with no MCP permission) in API and UI: management actions denied, controls hidden or locked, section absent without `mcpgw:read`, `mcpgw:*` on the Roles page, every change in the Audit Log with user and detail.
2. Negative matrix: revoked, expired, out-of-scope secret; off or unexposed tool; redirect; oversized arguments and result.
3. `grep` of every secret and header value over logs, audit, activity and API responses: zero hits.
4. A regex rule blocks an argument and another one blocks a result; an e-mail passes in clear (PII policies do not apply).
5. Catalog: `routerly mcp-server catalog verify` returns every entry reached.

## Local (stdio) transport (ROUT-829)

Owner decision (26/11): any MCP server can be connected, and a server has no limit and no security profile of its own. So `mcpgw:manage` chooses the command that runs. There is no allow-list.

U = unit test in `modules/mcp/gateway/stdio.test.ts` or `modules/api/mcp-servers.test.ts`.

| Id | Threat | Control | Evidence |
|---|---|---|---|
| S1 | Code execution by whoever holds `mcpgw:manage` | **Accepted**: it is the purpose of the transport. Permission required, change audited (command and variable names), risk stated in dashboard, CLI and docs | U |
| S3 | Shell injection | `spawn` with `shell: false` | U |
| S4 | Service secrets reaching the process | Environment limited to six system variables plus the server's own | U |
| S5 | Orphan processes | Process group closed (SIGTERM, SIGKILL after 2 s), also on service SIGTERM/SIGINT/exit | U |
| S6 | Values leaking | `env` encrypted at rest, names only in API and audit; arguments never audited; stderr only in test/discover answers, values masked | U |
| S7 | Unbounded output | Buffer cap on stdout, 1 KB tail of stderr | U |

Residual: the process runs as the service user and can read the Routerly home; arguments are readable with `mcpgw:read`; a process calling `setsid()` leaves the group; on `kill -9` of the service the processes end only when they see stdin close.
