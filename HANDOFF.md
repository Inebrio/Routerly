# HANDOFF ROUT-437 (ritorno da Testing: D1, D2, D3)

## Fatto
- D1 (AC3): sync.ts: un modello catalog rimosso/deprecato passa a `enabled:false` + `unavailable` + `autoDisabled:true` (nuovo campo opzionale ModelInstance). Al rientro, se `autoDisabled`, torna abilitato (enabled assente); un modello disabilitato a mano o ancora "new" resta disabilitato. `POST /api/models/state` azzera `autoDisabled`; `PUT /api/models/:id` lo conserva.
- D2 (AC3, CLI): `model show` stampa "Used by routers"; `router show` e `router model list` mostrano lo stato (unavailable/disabled). Best-effort senza permessi di lettura. Dashboard gia' copriva badge + tooltip router (ModelsPage, RouterRoutingTab).
- D3 (AC8): `syncConnectionsFromCatalog` non fa nulla (`catalogAvailable:false`) se un repo catalogo abilitato ha errore (il fallback BUILTIN_CATALOG faceva sparire i modelli del repo).
- Test: service catalog+api (1321), CLI model/router/connections (493) verdi; tsc cli e service ok. CHANGELOG aggiornato.

## Da provare
1. providers.json senza un modello abilitato + `catalog refresh` -> `model show` = `enabled:false`, `unavailable (removed)`, "Used by routers"; `router model list` mostra Status; rientro -> riabilitato.
2. Repo catalogo 404 + `catalog refresh` -> nessun modello unavailable, nessun evento.
3. Non provati in test precedente: dashboard AC1-AC5, AC6, AC7, 204 di AC9, deprecazione AC3.
Dashboard/CLI: impacted, coperti.
