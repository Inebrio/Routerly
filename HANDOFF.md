# HANDOFF ROUT-723

## Fatto
- Ritorno 1 (AC1): `GET /api/models` (e le risposte di create/update modello) ora espone i campi piatti `verifiedCapabilities` e `verifiedAt`, alias di `conformance.verified` e `conformance.verifiedAt` dell'ultima verifica. `conformance` resta invariato (cambio additivo, nessuna rottura per dashboard/CLI esistenti). Modello mai verificato: campi assenti.
  - Codice: `packages/service/src/modules/api/api.ts` (`redactModelSecrets`).
- CLI: `routerly model show <id> --json` stampa il modello cosi' come arriva dall'API, quindi include i due campi (test aggiunto).
- Dashboard: nessun cambio; badge/data/azione Verifica leggono gia' `conformance` (AC3 gia' provato in test).
- Docs: `docs/api/management.md` documenta i due campi. README valutato: non serve modifica (AC5).
- Rebase sul `release/0.6.1` locale (964295fd, include ROUT-713/737/721/722/748): scartati i commit duplicati di ROUT-713/ROUT-737 gia' presenti in release; conflitto HANDOFF.md risolto; CHANGELOG.md e docs/api/management.md ora mergiano puliti.
- CHANGELOG: voce in [Unreleased] > Added per `verifiedCapabilities`/`verifiedAt`.

## Resta
- Nulla di codice.

## Come provare
- `npm ci --ignore-scripts && npm run build -w packages/shared`
- `npm test -w packages/service -- api.test conformance` (873 ok, include il caso "GET /api/models exposes verifiedCapabilities and verifiedAt")
- `npm test -w packages/cli -- model` (131 ok)
- `npm test -w packages/dashboard -- ModelsPage` (93 ok)
- Box: `curl -H "Authorization: Bearer <admin>" http://<box>:3000/api/models | jq '.[] | {id, verifiedCapabilities, verifiedAt}'` dopo `POST /api/models/<id>/conformance`.

## Aggiornamento merge (conflitto CHANGELOG)
- Mergiato release/0.6.1 nel branch; unico conflitto CHANGELOG.md (voce DeepSeek + voce "Pass-through traces"), tenute entrambe le righe in `### Fixed`.
- Test: `npm test -w packages/service -- src/modules/provider` → 22 file, 508 test verdi.
- Resta: prova reale UAT-20-04 su box (deepseek-flash, deepseek-v4-pro, custom con https://api.deepseek.com/v1) nel turno di test.
