# Cache bench

`tools/cache-bench/` measures what Routerly costs in prompt cache compared with Claude Code going straight to the provider. It runs the same `claude -p` task on a fixed repository both ways, one factor per step, and reads the cache counters from the Claude Code session log and from Routerly's usage records.

Run it against a **test instance only**, never against an instance that serves real traffic: it creates routers (and, in a dry run, connections and models), changes them between turns and deletes them at the end. A real run **uses provider quota**: keep the repetitions low and do not run it while other agents are working on the same subscription. Runs are sequential.

## Dry run

No provider is called: the Claude and non-Claude models are temporary models pointing at the [provider mocks](provider-mocks.md), whose `mock-cache` credential simulates the Anthropic prompt cache.

```bash
export ROUTERLY_BENCH_TOKEN=...          # API token of the test instance
npm run cache-bench -- --routerly http://127.0.0.1:3000 --dry-run --out result.json
```

The bench starts the mocks on `127.0.0.1`, so the instance has to run on the same machine. Otherwise start them yourself (`npm run provider-mocks -- --host 0.0.0.0`) and pass `--mock-url http://<address>:4010`, an address both the instance and the bench can reach.

Where Claude Code is not installed, add `--claude tools/cache-bench/fake-claude.mjs`: a stand-in that speaks the same flags and writes the same log. Its numbers only prove that the bench works. A dry run with the real client also uses no quota, but its numbers are the mock's estimates (4 characters per token, 5-minute cache), not the provider's.

## Real run

```bash
export ROUTERLY_BENCH_TOKEN=...
npm run cache-bench -- --routerly http://test-instance:3000 \
  --models claude-sonnet-5-5,claude-haiku-5-5,claude-3-5-haiku --gemma gemma3:27b \
  --reps 2 --out result.json
```

- `--models` are models of the instance (id, `connection/model` or upstream name), **most expensive first**: the client asks for the first one, and a router never promotes beyond the requested model. Use a name with its connection when several connections carry the same model.
- `--gemma` is the non-Claude model of the two alternation steps; without it they are skipped.
- Direct runs sign in with `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) or a login stored in `--claude-config-dir`. Every other `ANTHROPIC_*` and `CLAUDE*` variable of the shell is dropped. Use the same provider account as the instance's connection, or the two sides do not share a cache.
- Routed runs use `ANTHROPIC_BASE_URL` (the `--routerly` address) and the token of the temporary router.
- Every run asks for the same cache lifetime (`--cache-ttl 5m` by default). Left to itself (`client`) Claude Code chooses it from how it is signed in, and the pause of the beyond-lifetime steps (`--gap-seconds`, 330) would not expire a 1-hour cache.
- `--rungs router-off,optimizer-*` runs only those steps, plus the direct run each is compared with. `--list` prints them all.

## Tokens and permissions

| Variable | Permissions | Used for |
|---|---|---|
| `ROUTERLY_BENCH_TOKEN` | `router:read`, `router:write`, `optimizers:read`, `optimizers:manage`, `model:read`; in a dry run also `connections:manage` | configure each step, delete what was created |
| `ROUTERLY_BENCH_USAGE_TOKEN` | `report:read` | read the usage records; defaults to the token above, which then needs `report:read` too |

With the CLI: `routerly token create cache-bench --scope router:read,router:write,optimizers:read,optimizers:manage,model:read,connections:manage,report:read --days 1`. Of the built-in roles only an admin or a role with these permissions can grant them; a read-only (viewer) token is refused with `403`. Tokens are read from the environment only and never written to the output.

## Steps

| Step | Factor |
|---|---|
| `direct-task` | Claude Code straight to the provider, one task |
| `router-off` | router with one model, every setting off |
| `call-settings` | effort forced (`--effort`, default `low`) |
| `optimizer-<id>` | one optimizer alone: `session-dedup`, `ccr`, `rtk`, `caveman`, `headroom`, `json-table` |
| `optimizer-<id>-rewrites` | the optimizers that move the cached prefix, with cache rewrites allowed |
| `compactor` | clear old tool results |
| `direct-conversation` | direct, three turns |
| `models-<2\|3>[-keep][-inertia]` | two or three Claude models, `keepModelInToolLoop` off or on, with or without the inertia policy; three turns |
| `alternate-within` | Claude, the non-Claude model, Claude, within the cache lifetime |
| `direct-conversation-gap`, `alternate-beyond` | the same with a pause before the third turn |

Every routed step starts from a router with every switch written as off, changes one thing, and reads the configuration back from the instance. The multi-model steps use the `health`, `context` and `cheapest` policies; pass your own with `--policies policies.json` (the `policies` array of a router). A step is `skipped`, with the reason, when the instance has no such policy or optimizer or too few models were given.

Before the first step the bench runs the task once directly and once through a router of each Claude model, and discards those runs: what every run shares is then already cached, so no step pays for it only because it came first. Each run adds a random line of fixed length to the system prompt, so its instructions and task start cold.

## Output

One JSON document, described by `tools/cache-bench/output.schema.json`. For each step:

- `claude`: counters of the session log — `calls`, `totals` and `perMessage` (context, input, cache write, cache read, output tokens), `costEquivalent`, the same by model (`byModel`) and every message with its repetition, turn and 5-minute / 1-hour writes;
- `routerly`: the same from the usage records of the step's router, with the models that served, the errors, the calls Routerly made on its own (`internal`, for example a routing model) and `effects`: what call settings, optimizers and compactor actually did. **A step whose setting did nothing measures nothing**: check `effects` before reading its ratio as the cost of that setting;
- `ratioToDirect`: calls, cache writes, cache reads and cost equivalent divided by those of the direct step named in `reference`, both from the session logs. With every setting off, cache writes are expected within 5% of the direct run.

`costEquivalent` is in input-token equivalents: input 1×, cache write 1.25×, cache read 0.1×, output 5×. It does not apply model prices, so read `byModel` when more than one model answered.

The command exits with `1` when a step failed or something it created could not be deleted (listed in `leftovers`). A failed direct run stops the bench at once.
