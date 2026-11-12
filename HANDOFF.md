# HANDOFF ROUT-437 (ritorno da Testing: D1)

## Fatto
- D1: `routerly model edit <id> --reset <campo>` non rimanda piu' il prezzo piatto del campo resettato (commit 2091355b), quindi il servizio (`applyCatalogReset`, api.ts) applica subito il valore del catalogo. Il fix non era nel build testato (1e1e1867).
- Test CLI `model.test.ts` (133) e suite `packages/service/src/modules/api` (1224) verdi.

## Da provare
`model edit X --input-price 9.99` poi `model edit X --reset inputPerMillion` -> `model show X` deve mostrare il prezzo del catalogo, campo "catalog".
Resto dell'item invariato (AC1-AC9 gia' PASS nel test precedente). Dashboard/CLI: impacted, coperti.

## Rebase/merge
Merge di origin/release/0.6.1 fatto; unico conflitto CHANGELOG.md (tenute entrambe le voci). Test CLI model (140) e service api (1230) verdi.

Rebase/merge su release/0.6.1 verificato: nessun conflitto residuo, test CLI model verdi (140).
