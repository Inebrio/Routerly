# HANDOFF ROUT-728

## Cosa fatto
- Fix Anthropic `response_format: json_object`: `applyJsonMode` in `provider/anthropic.ts` (chat e stream) aggiunge istruzione di sistema "un solo oggetto JSON, senza markdown"; `provider/json-fence.ts` toglie un singolo fence markdown che avvolge l'intera risposta se il modello lo emette comunque. anthropic-oauth eredita.
- CHANGELOG e `docs/reference/provider-compatibility.md` aggiornati.
- Rework merge candidate: `release/0.6.1` (locale 964295fd e origin 514b3833) e' gia' antenato di HEAD; `git merge-tree` con release senza conflitti; nessun marker in CHANGELOG.md (entrambe le voci Fixed presenti).
- Dashboard/CLI: not_impacted (fix interno al provider, nessun cambio di wire verso il client).

## Come provare
- `npm test -w packages/service -- anthropic json-fence capability` -> 8 file, 227 test verdi.
- Reale: `routerly model conformance claude-haiku-4-5` (anthropic e anthropic-oauth), caso json-mode PASS.

## Cosa resta
- json_schema Anthropic e json mode bedrock/vertex/gemini: ROUT-730.
- Aggiornare la riga "limited" in provider-compatibility.md dopo la prova reale.
- README non necessario (AC3).
