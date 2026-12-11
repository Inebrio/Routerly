# Cache bench

`tools/cache-bench/` measures what Routerly costs in prompt cache compared with Claude Code going straight to the provider. It runs the same `claude -p` task on the same repository both ways, changes one setting per step, and reads the cache counters from the Claude Code session log and from Routerly's usage records.

Run it against a **test instance only**: it creates routers (and, in a dry run, connections and models), changes them between turns and deletes them at the end. It refuses `192.168.1.37` and every host listed in `ROUTERLY_BENCH_REFUSED_HOSTS` (comma separated), by name, by resolved address or as the Public URL of the instance. A real run **uses provider quota**: it asks for `--confirm-quota`, refuses to start while another `claude` process runs on the machine, and runs everything in sequence.

## Dry run

No provider is called: the Claude and non-Claude models are temporary models pointing at the [provider mocks](provider-mocks.md), whose `mock-cache` credential simulates the Anthropic prompt cache.

```bash
export ROUTERLY_BENCH_ADMIN_TOKEN=...    # API token of the test instance
npm run cache-bench -- --url http://127.0.0.1:3000 --dry-run --out result.json
```

The bench starts the mocks on `127.0.0.1`, so the instance has to run on the same machine. Otherwise start them yourself (`npm run provider-mocks -- --host 0.0.0.0`) and pass `--mock-url http://<address>:4010`, an address both the instance and the bench can reach.

The dry run uses a simulated client by default, which needs no Claude Code: it speaks the same flags and writes the same session log, so its numbers only prove that the bench and the instance work together. `--client claude` runs the real Claude Code against the mocks, with a temporary home and configuration directory that are removed at the end: no stored login is read and no quota is used. Its token counts are the mock's estimates (4 characters per token), not the provider's.

## Real run

```bash
export ROUTERLY_BENCH_ADMIN_TOKEN=...
npm run cache-bench -- --url http://test-instance:3000 --confirm-quota \
  --model-a claude-sonnet-5-5 --model-b claude-haiku-5-5 --model-c claude-3-5-haiku \
  --model-gemma gemma3:27b --out result.json
```

- `--model-a`, `--model-b`, `--model-c` are Claude models of the instance (id, `connection/model` or upstream name). The client asks for model A; the two- and three-model steps add the others in order. Use the id with its connection when several connections carry the same model.
- `--model-gemma` is the non-Claude model of the two alternation steps.
- A step that lacks its models is `skipped`, with the reason.
- Before the first session the bench configures a router, reads it back and reads its usage: a token that lacks a permission, or an instance older than this bench, stops it before any quota is used.
- Direct runs sign in with `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or a login stored in `--claude-config-dir`. Every other `ANTHROPIC_*` and `CLAUDE*` variable of the shell is dropped. Use the same provider account as the instance's connection, or the two sides do not share a cache.
- Routed runs use `ANTHROPIC_BASE_URL` (the `--url` address) and the token of the temporary router.
- `--reps` sets the repetitions of each step (default 2).

| Option | Default | Effect |
|---|---|---|
| `--steps <ids>` | all | only these steps (comma separated, `prefix*` allowed), plus the direct run each is compared with |
| `--list` | | print the steps and exit |
| `--effort <low\|medium\|high>` | `low` | effort forced by `call-settings` |
| `--policies <file.json>` | `context`, `health`, `cheapest`, `performance` | routing policies of the multi-model steps (the `policies` array of a router) |
| `--inertia-policy <type>` | none | routing policy type added by the `-inertia` steps, which are skipped without it |
| `--gap-short <s>`, `--gap-long <s>` | 30, 330 | pause of the two alternation steps |
| `--cache-ttl <5m\|1h\|client>` | `5m` | cache lifetime asked by every run |
| `--direct-model <name>` | upstream name of model A | model name sent to the provider by the direct runs |
| `--workdir <dir>` | `<tmp>/routerly-cache-bench` | fixed working directory; the repository in it is rebuilt before every run, and only if the bench created it |
| `--keep` | off | keep what the bench created on the instance |

Left to itself (`--cache-ttl client`) Claude Code chooses the cache lifetime from how it is signed in. With one hour, the long pause does not expire the cache and writes cost twice the input price instead of 1.25 times: the result then carries a `ttlMismatch` warning when a step and its direct run used different lifetimes.

## Tokens and permissions

| Variable | Permissions | Used for |
|---|---|---|
| `ROUTERLY_BENCH_ADMIN_TOKEN` | `router:read`, `router:write`, `optimizers:read`, `optimizers:manage`, `model:read`, `settings:read`; in a dry run also `connections:manage` | configure each step, delete what was created |
| `ROUTERLY_BENCH_USAGE_TOKEN` | `report:read` | read the usage records; defaults to the token above, which then needs `report:read` too |

With the CLI: `routerly token create cache-bench --scope router:read,router:write,optimizers:read,optimizers:manage,model:read,settings:read,connections:manage,report:read --days 1`. The built-in `admin` and `operator` roles hold all of them; the `viewer` role does not, and a missing permission stops the bench with `403` before any session runs. Tokens are read from the environment only and are never written to the output or the log.

## Steps

| Step | What it changes |
|---|---|
| `direct` | Claude Code straight to the provider, two turns |
| `one-model-off` | router with one model, every setting off |
| `call-settings` | effort forced on every call |
| `optimizer-<id>` | one optimizer alone, for every optimizer the instance lists, with cache rewrites inhibited (`inhibitCacheRewrites`) |
| `optimizer-<id>-rewrites` | for the optimizers that move the cached prefix, the same with cache rewrites not inhibited |
| `compactor` | the compactor, always on, clearing old tool results |
| `models-<2\|3>[-keep][-inertia]` | two or three Claude models, `keepModelInToolLoop` off or on, with or without the inertia policy |
| `direct-alternate-within-ttl`, `alternate-within-ttl` | three turns with a short pause before the third; routed, Claude, the non-Claude model, Claude |
| `direct-alternate-over-ttl`, `alternate-over-ttl` | the same with a pause longer than the cache lifetime |

Every routed step starts from a router with every switch written as off, changes one thing, and reads the configuration back from the instance: a setting that did not stick fails the step. An alternation changes the model of the router through the API between turns, in one client session. `call-settings` fails when Routerly applied no setting. `optimizer-llmlingua-2` is skipped when the instance has no usable runtime and model.

## Fairness between the two sides

- The repository is recreated at the same path before every run; the task, the model, the allowed tools (read only), the setting sources and the MCP configuration are the same; auto memory and non-essential traffic are off.
- Each session adds a random line of fixed length to its first message, so its conversation starts cold.
- What every session shares is written to the cache before the ladder by discarded runs: one direct, one through a router of each Claude model.
- A step that changes what is sent (call settings, an optimizer, the compactor) or that pauses gets a discarded run of its own, with its own settings, just before it. Without it the first measured call pays for writing a prefix only because the earlier warm-up did not have it.

## Output

One JSON document, described by `tools/cache-bench/output.schema.json`: `run` (date, commit, instance and client version, models, weights, warnings), `steps` and `leftovers` (what could not be deleted).

Each step has `id`, `factor`, `arm` (`direct` or `routerly`), `reference` (the direct step it is compared with), `status` (`ok`, `skipped` or `failed`, the last two with a `reason`), `appliedConfig` (as read back from the instance) and:

- `reps`: for each repetition the `messages` of the session log (turn, model, context, input, cache write with its 5-minute and 1-hour parts, cache read and output tokens, equivalent cost), their `totals` and `perMessage` averages, and `routerlyUsage`, the same calls as Routerly's usage records count them. The two sources are kept apart;
- `calls`, `totals`, `perMessage`, `equivalentCost` and `byModel` over all repetitions;
- `effects`: what call settings, optimizers and the compactor actually did according to the usage records;
- `ratioToDirect`: `cost`, `cacheWrite` and `cacheRead` divided by those of the reference, from the session logs;
- `prefixViolations` (per repetition, dry run only): requests in which the mock saw the cached prefix rewritten, or the model changed.

`equivalentCost` is in input-token equivalents: input 1×, cache write 1.25×, cache read 0.1×, output 5×. It does not apply model prices, so read `byModel` when more than one model answered. A value that is not known is `null`, never `0`.

| Warning | Meaning |
|---|---|
| `noEffect` | the optimizer or compactor of the step changed no request: its ratio is not the cost of that setting |
| `usageDiffers` | the session log and Routerly's usage disagree on calls or cache counters |
| `unknownTokens` | some calls have no token count in Routerly's usage |
| `ttlMismatch` | the step and its reference wrote the cache with different lifetimes |
| `warmUpFailed` | a discarded run failed (in `run.warnings`) |

With every setting off, `one-model-off` is expected to write the cache within 5% of `direct`. The command exits with `1` when a step failed or something it created could not be deleted.

## Reading the table

`--table <result.json>` turns a saved result into a Markdown table, without a run, an instance, a token or any quota; `--table-out <file>` writes it to a file instead of the standard output.

```bash
npm run cache-bench -- --table result.json --table-out table.md
```

One row per step, in the order of the ladder, with the numbers exactly as the result has them (no further rounding):

| Column | Meaning |
|---|---|
| `calls` | calls that answered the client, over all repetitions |
| `context/msg`, `write/msg`, `read/msg` | average context, cache write and cache read tokens of one message |
| `cost eq.` | equivalent cost of the step (input 1×, cache write 1.25×, cache read 0.1×, output 5×) |
| `ratio cost`, `ratio write`, `ratio read` | the step divided by its `direct` run, from the session logs: `1` is the same as going direct |

A `-` is a value that is not known, never `0`. A step that was `skipped` or `failed` shows its reason in the status column and `-` everywhere else. The warnings of the run and of each step (`noEffect`, `usageDiffers`, `ttlMismatch`, `unknownTokens`, see above) are listed under the table: a ratio with a warning is not a measure of the setting. The header line gives the date, commit, dry or real run and cache lifetime, so the table can be published as it is.

## Tests

```bash
npx vitest run test/cache-bench.test.ts test/provider-mocks.test.ts
cd packages/service && npx vitest run src/modules/reverse-proxy/cache-prefix
```

The second command runs the whole ladder in dry run against the server in the same process, with the simulated client.
