# HANDOFF ROUT-642 (dopo ritorno 1)
## Fatto
- Rotte corrette in sez. 1 e 8 (`/dashboard/connections/new`, `/dashboard/models/new`, `/dashboard/models/:id`); nota in sez. 0 su `/connections/new` (401).
- Screenshot della fase Test copiati in docs/analisi/ROUT-642/ (12 PNG, 1280 e 390 px) e citati nel documento.
- Problemi marcati [B] (browser: P7, P8, con esiti dalla prova) e [C] (solo da codice: P1-P6, P9, P10); sez. 0, 3 e 8 allineate.
- Nessun codice modificato (AC5). Dashboard/CLI: not_impacted.
## Resta
- AC4: rtr2 non ha comando per creare item; i sotto-item 1-6 (sez. 6) vanno creati da Carlo in Backlog «Da decidere». Non risolvibile in sviluppo.
- Admin temporaneo sulla box 192.168.1.31 da rimuovere (journal box).
## Come provare
- Leggere il documento; aprire docs/analisi/ROUT-642/*.png.
