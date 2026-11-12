# HANDOFF ROUT-722

- Il conflitto del merge candidate era stantio: `feature/ROUT-722` contiene già `origin/release/0.6.1` (ancestor), `git merge origin/release/0.6.1` = "Already up to date". Nessun rebase necessario, nessun conflitto (CHANGELOG incluso).
- Il lavoro funzionale (corpus fisso, runner, `routerly model conformance <id>`, persistenza per modello, avviso unverified/limited in API/CLI/dashboard) è già in release/0.6.1 via ROUT-713. Nessuna modifica di codice in questo item.
- Test rilanciati (verdi): `npm test -w packages/service -- conformance` (5), `npm test -w packages/cli -- model` (130).
- AC4 README: nessuna modifica; doc in docs/reference/provider-compatibility.md.
