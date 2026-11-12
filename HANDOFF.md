# HANDOFF ROUT-721

## Cosa fatto
- Rebase su `release/0.6.1` locale (a0f7102f, include ROUT-713, ROUT-737, ROUT-722). Unico conflitto: HANDOFF.md (add/add con quello di ROUT-722), risolto tenendo questo.
- Il commit docs (`docs/api/management.md` senza `GET /api/models/:id` + riga CHANGELOG) e' stato scartato dal rebase: identico gia' presente in release tramite ROUT-713 (6f4faf67).
- La pipeline `provider/compat` (normalize) e la migrazione di ROUT-703/704 sono gia' in release via ROUT-713.
- Diff residuo verso release/0.6.1: solo questo HANDOFF.md.
- Dashboard/CLI: non impattati (dichiarato not_impacted).

## Come provare
- `npm test -w packages/service -- normalize messages-compat responses-compat registry` -> 8 file, 137 test verdi.
- `grep -rnE "GET /api/models/:id\b[^/]" docs README.md` -> nessun risultato (in src restano solo i test di `/api/models/:id/apikey`, endpoint diverso ed esistente).

## Cosa resta
- Nulla: candidate ora fast-forward su release/0.6.1. Rifare box deploy e advance in fase test.

## Rebase su release/0.6.1
Merge di release/0.6.1 nel branch: unico conflitto CHANGELOG.md (entrambe le voci "Fixed" mantenute). Test service anthropic+capability verdi (222). Dashboard/CLI: not_impacted.
