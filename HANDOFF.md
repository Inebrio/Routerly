# HANDOFF ROUT-723

## Fatto
- Rebase del branch `feature/ROUT-723` su `release/0.6.1` (FETCH_HEAD): nessun conflitto (CHANGELOG.md incluso), 2 commit riapplicati (ROUT-713 docs, ROUT-737 usage).
- Le superfici di ROUT-723 sono gia' in release da ROUT-713 (nome "conformance"): `POST /api/models/:id/conformance`, `conformance` nella lista modelli (risultato + data), permessi `model:read`/`model:write` in `api.ts`, CLI `model list|show|conformance`, pagina Modelli con badge, data e azione Verifica.
- Nessun codice nuovo necessario nel branch.

## Resta
- Nulla di codice. AC3 (Playwright tema chiaro/scuro) da provare in fase test.

## Come provare
- `npm ci --ignore-scripts && npm run build -w packages/shared`
- `npm test -w packages/service -- usageNdjson loader api.test conformance` (927 ok)
- `npm test -w packages/cli -- model` (130 ok)
- `npm test -w packages/dashboard -- ModelsPage` (93 ok)
