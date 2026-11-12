# HANDOFF ROUT-731

## Cosa fatto
## Quarto giro (ritorno AC8)
- README: riga sobria dopo la prova rapida (stella su GitHub), sezione `## Help the project` tra Known limits e License (issue con cosa includere e avviso di togliere chiavi/token, Discussions per configurazione e client, stella, contributi), voce nell'indice, riga finale ora punta a CONTRIBUTING.md.
- Nuovo `CONTRIBUTING.md`: segnalazioni (cosa includere, SECURITY.md per vulnerabilita'), fork da `develop`, build/test/lint, conventional commit (link a docs/contributing/releasing.md), PR su `develop`.
- Test in `docs-consistency.test.ts`: posizione dell'invito (dopo Quick proof, non nella prima schermata; sezione prima di License), link issue presente, link relativi di README e CONTRIBUTING esistenti. 12 test verdi.
- Link esterni: repo 200, discussions 200, issues/new/choose 302 verso login (comportamento GitHub per utenti anonimi). Prova: /opt/routerly/evidence/ROUT-731/ac8-links.txt
- AC1/AC3 (tag v0.6.1 assente): non risolvibile nello sviluppo, dipende dal rilascio.

- Terzo giro (ritorno per conflitto CHANGELOG.md): il branch contiene gia' `release/0.6.1` locale (79e22dfb) e `origin/release/0.6.1`; `git merge-tree release/0.6.1 HEAD` pulito, CHANGELOG senza marker. Il ritorno era riferito a un candidate precedente al secondo rebase. Nessuna modifica di contenuto.
- Nota: merge simulato con `mc/ROUT-728` va in conflitto solo su HANDOFF.md (file per-item), non su CHANGELOG.
- Rebase su `release/0.6.1` (79e22dfb, include ROUT-723). Conflitti: CHANGELOG.md e routing.md si risolvono da soli; HANDOFF.md (file condiviso tra item) risolto tenendo quello di release e riscrivendo questo. Commit di solo handoff precedente scartato.
- Diff verso release: README landing, `docs/assets/decision-trace.png`, intro/quick-start/installation (pin v0.6.1), sezione model-preference in `docs/concepts/routing.md`, tagline `website/docusaurus.config.ts`, CHANGELOG (voce ROUT-731 sotto Changed, accanto a ROUT-696 e ROUT-723), `docs-consistency.test.ts`.
- Dashboard/CLI: not_impacted (solo docs/README e un test).

## Come provare
- `npm test -w packages/service -- docs-consistency` -> 9 test verdi.
- `git diff release/0.6.1 --stat` -> 9 file, nessun marker di conflitto.

## Cosa resta
- Screenshot dashboard 1280/390 px e render README per Plane non prodotti.
- Licenza AGPL: formulazione da validare dal proprietario prima della pubblicazione.
- Pubblicare solo dopo il tag v0.6.1.
