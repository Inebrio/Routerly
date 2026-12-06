# Cache bench

Measures what Routerly costs in prompt cache compared with Claude Code going straight to the provider, one setting per step.
Full documentation: [docs/contributing/cache-bench.md](../../docs/contributing/cache-bench.md). Test instances only.

```bash
export ROUTERLY_BENCH_ADMIN_TOKEN=...   # API token of a TEST instance
export ROUTERLY_BENCH_USAGE_TOKEN=...   # API token with report:read (default: the one above)

# No provider, no quota: provider mocks and temporary models
npm run cache-bench -- --url http://127.0.0.1:3000 --dry-run --out result.json

# The steps and what each changes
npm run cache-bench -- --list
```

| File | Content |
|---|---|
| `index.mjs` | command line and runner |
| `ladder.mjs` | the steps, as data, and the prompts |
| `client.mjs` | runs `claude -p` and reads its session log |
| `simulated-client.mjs` | stand-in client of the dry run |
| `routerly.mjs` | management API calls |
| `metrics.mjs` | counters, ratios and warnings |
| `guard.mjs` | refused hosts and other running Claude Code processes |
| `output.schema.json` | contract of the result |
| `fixture-repo/` | the repository the task works on |
