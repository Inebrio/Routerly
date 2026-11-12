# HANDOFF ROUT-728 — sviluppo (rework conflitto merge candidate)

## Cosa è stato fatto
- Il conflitto veniva dal branch `release/0.6.1` **locale** (avanti rispetto a `origin/release/0.6.1`, già incluso): conteneva ROUT-723 (voce CHANGELOG nella stessa sezione).
- Merge di `release/0.6.1` locale nel branch feature (commit `chore: merge release/0.6.1 locale nel branch feature (ROUT-728)`).
  - `CHANGELOG.md`: auto-merge pulito; rispetto a release/0.6.1 l'unica differenza è la voce **Anthropic JSON mode (ROUT-728)** in `### Fixed`.
  - `HANDOFF.md`: conflitto risolto tenendo la versione del branch, poi riscritto (questo file).
- Codice del fix invariato: `packages/service/src/modules/provider/anthropic.ts`, `json-fence.ts` + test.

## Test
- `npm test -w packages/service`: 221 file, 4432 test, tutti verdi.

## Cosa resta
- Nulla di codice. Dashboard/CLI: not_impacted (fix interno al provider Anthropic).
- Fase test: conformance reale `routerly model conformance` su claude-haiku-4-5 (anthropic e anthropic-oauth), json-mode PASS.

## Come provare
- `git merge-tree --write-tree release/0.6.1 HEAD` → nessun conflitto.
- `npm test -w packages/service -- anthropic json-fence`
