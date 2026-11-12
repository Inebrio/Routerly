# HANDOFF ROUT-728 — sviluppo (ritorno dal test: riga docs)

## Cosa è stato fatto
- Ritorno dal test: AC1 e AC2 PASS sulla box 192.168.1.31; unico difetto la tabella "First conformance run" in `docs/reference/provider-compatibility.md`.
- Righe anthropic e anthropic-oauth (claude-haiku-4-5) passate da `limited` a `conformant`, con nota: json-mode fallito al primo giro, corretto da ROUT-728, rieseguito il 2026-11-12 (prove in /opt/routerly/evidence/ROUT-728/uat-conformance-*.json).
- Codice del fix invariato (`anthropic.ts`, `json-fence.ts` + test).

## Test
- `npm test -w packages/service -- anthropic json-fence`: 7 file, 215 test, tutti verdi.

## Cosa resta
- Nulla. Dashboard/CLI: not_impacted (fix interno al provider Anthropic, modifica solo docs in questo giro).

## Come provare
- `sed -n 370,380p docs/reference/provider-compatibility.md`: righe anthropic e anthropic-oauth `conformant`.
- `npm test -w packages/service -- anthropic json-fence`
