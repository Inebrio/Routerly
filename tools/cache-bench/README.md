# Cache bench

Measures what Routerly costs in prompt cache compared with Claude Code going straight to the provider.
Full documentation: [docs/contributing/cache-bench.md](../../docs/contributing/cache-bench.md).

```bash
export ROUTERLY_BENCH_TOKEN=...   # API token of a TEST instance
npm run cache-bench -- --routerly http://127.0.0.1:3000 --dry-run --out result.json
```
