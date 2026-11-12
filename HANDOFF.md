# HANDOFF ROUT-721

- Rebase del branch su origin/release/0.6.1 eseguito senza conflitti (CHANGELOG.md incluso: una sola riga aggiunta in Fixed).
- La pipeline `provider/compat` (normalize) e la migrazione di ROUT-703/704 sono gia' in release/0.6.1 tramite il merge di ROUT-713. Il branch porta solo il commit docs: `docs/api/management.md` senza `GET /api/models/:id` inesistente + riga CHANGELOG.
- Dashboard/CLI: non impattati da questo diff (solo docs).
- Test: `npm test -w packages/service` -> 220 file, 4418 test verdi.
- Resta: nulla.
