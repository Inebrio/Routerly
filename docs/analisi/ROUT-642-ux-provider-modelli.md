# ROUT-642 — Analisi UX/UI: provider, connessioni e modelli, e proposta di vista ad albero

Stato: proposta, da confermare da Carlo prima di implementare. Nessuna modifica al codice.

## 0. Metodo e limiti delle prove

- Le prove sono di due tipi, indicati per ogni problema nella sez. 3: **[B]** riprodotto in browser sulla build installata 5d18c346 (box 192.168.1.31, viewport 1280 e 390 px, screenshot in `docs/analisi/ROUT-642/`, file `<rotta>-<larghezza>.png`); **[C]** ricostruito dal codice (file:riga) e dalle rotte (`packages/dashboard/src/App.tsx`), non riprodotto in browser.
- **Dichiarazione (ritorno 1 del Test)**: i problemi **P1-P6, P9, P10** restano **ipotesi ricostruite dal codice**, non riprodotte su una build installata. Motivo: la sessione di sviluppo non ha una box assegnata (l'hook di rtr blocca l'accesso alla box di test) e senza accesso non si può creare l'utente di prova. Solo **P7 e P8** hanno una prova in browser (build 5d18c346, box .31). P1-P6, P9, P10 sono da confermare riproducendo i percorsi T1-T6 della sez. 2 sulla build installata (1280 e 390 px, tema scuro e chiaro) all'inizio del sotto-item corrispondente (sez. 6), prima di cambiare codice. Le conclusioni delle sez. 4-5 non poggiano su un solo problema non provato: la raccomandazione C poi A regge già con P7, P8 e con le mancanze verificabili nel codice (nessun campo `enabled`, nessun controllo permessi nei form).
- Rotte reali: tutte sotto `/dashboard/` (`App.tsx:577,580`). `/connections/new` senza prefisso non è una rotta della dashboard: risponde 401 e mostra errori in console.
- Convenzione: **passaggio** = un click, un cambio pagina o un campo da compilare obbligatorio.

## 1. Inventario schermate

| Schermata | Rotta | Permessi | Righe |
|---|---|---|---|
| Elenco provider (connessioni) | `/dashboard/connections` | `connections:read` (vedere), `connections:manage` (azioni) | `ConnectionsPage.tsx` 166 |
| Form connessione | `/dashboard/connections/new`, `/dashboard/connections/:id/edit` | `connections:manage` | `ConnectionFormPage.tsx` 304 |
| Elenco modelli + tab Salute | `/dashboard/models` (`?tab=health`, `?provider=`, `?connection=`) | `model:read`; `model:write`, `resilience:manage`, `report:read`, `connections:read` | `ModelsPage.tsx` 748 |
| Form modello | `/dashboard/models/new` (`?clone=`, `?provider=&modelId=`, `?connection=`), `/dashboard/models/:id` | `model:write` | `ModelFormPage.tsx` 1082 |
| Discovery (catalogo) | `/dashboard/models/discover` | `model:read` | `ModelDiscoveryPage.tsx` 358 |

Voci di menu (`App.tsx:158-159`): «Providers» (connessioni) e «Models», due voci separate.

### Campi e azioni

- **Connessioni (lista)**: colonne etichetta, provider (+nome custom), endpoint, stato; azioni: icona «modelli» (link a `/models?connection=`), modifica, elimina (conferma), clic riga = modifica. Il tasto aggiungi è solo in barra. Nessun conteggio modelli, nessun prezzo, nessuna salute.
- **Connessione (form)**: provider, nome provider (custom), etichetta, credenziali/endpoint, toggle abilitata, salva/annulla. Non mostra quali modelli la usano.
- **Modelli (lista)**: filtri provider, connessione, ricerca; colonne id, provider, endpoint, input/output/cache $/M, contesto, conformance; azioni: test, verifica conformance, clona, modifica, elimina; pulsanti Discovery e Aggiungi modello; paginazione. Tab Salute: stato, circuito, error rate, p95, richieste, cooldown, reset.
- **Modello (form)**: 5 sezioni lunghe — Identificazione (id Routerly, provider upstream, modello upstream/preset), Connessione (preconfigurata o custom), Capabilities (decision/embedding), Prezzi (input/output/cache/cache write per M, contesto, timeout, tier per soglia), Limiti. Test connessione. Un solo salvataggio finale.
- **Discovery**: catalogo con filtri contesto, prezzo, «solo configurati», «solo embedding», reset; ordinamento colonne; azione per riga → apre il form modello precompilato.

## 2. Compiti principali: percorso attuale e passaggi (AC3 — colonna «dopo» nella sez. 5)

| # | Compito | Percorso attuale | Passaggi |
|---|---|---|---|
| T1 | Aggiungere un provider **e** i suoi modelli | Menu Providers → Aggiungi → compila form (provider, etichetta, chiave) → Salva → torna in elenco → icona modelli (`/models?connection=`) → Aggiungi modello (connessione già nel filtro) → form 5 sezioni → Salva; ripeti per ogni modello | 8 + 4 per ogni modello aggiuntivo |
| T2 | Importare dal catalogo | Menu Models → Discovery → filtra → riga → form precompilato (provider+modelId) → scegliere la connessione (non precompilata, solo provider) → Salva → ritorno a `/models` (si perde la posizione in Discovery) → rientrare in Discovery per il successivo | 6 + 4 per ogni modello successivo |
| T3 | Cambiare prezzo o capabilities | Menu Models → (filtro/ricerca) → modifica → sezione Prezzi/Capabilities → Salva | 5 |
| T4 | Disattivare un modello | Il modello **non ha un flag enabled**: l'unico modo è eliminarlo (Models → riga → elimina → conferma) oppure disabilitare l'**intera connessione** (Providers → modifica → toggle → Salva) | 4 (elimina, irreversibile) / 5 (connessione, effetto su tutti i suoi modelli) |
| T5 | Capire cosa usa una connessione | Providers → icona modelli → elenco filtrato; per prezzi e salute servono altre due viste (tab Salute, filtro ripetuto) | 3 (+3 per la salute) |
| T6 | Capire a quale connessione appartiene un modello / lo stato | Models → riga: la colonna mostra provider ed endpoint, non l'etichetta connessione né se è abilitata | 2 + apertura form (3) |

## 3. Problemi di usabilità (ogni problema = percorso riproducibile; AC2)

Prova = rotta + riferimento codice; [B] = confermato in browser con screenshot (sez. 8), [C] = solo da codice.

| ID | Problema | Prova / come riprodurre |
|---|---|---|
| P1 [C] | **Rimbalzo Providers ↔ Models**: due voci di menu per la stessa gerarchia; per aggiungere modelli a una connessione nuova si cambia sezione due volte | `App.tsx:158-159`; `ConnectionFormPage.tsx:169` torna sempre a elenco connessioni, mai ai suoi modelli. Riprodurre T1 |
| P2 [C] | **Duplicazione di filtri**: lo stato `?connection=` è un filtro della lista modelli, non una vista della connessione; l'icona «modelli» è un link-filtro | `ConnectionsPage.tsx:~121`, `ModelsPage.tsx:156,201` |
| P3 [C] | **Informazioni nascoste**: la lista connessioni non mostra n. modelli né salute; la lista modelli non mostra etichetta connessione né se la connessione è disattivata | colonne `ConnectionsPage.tsx:~85`, `ModelsPage.tsx:507-515` |
| P4 [C] | **Disattivazione modello assente**: solo eliminazione (distruttiva) o spegnimento dell'intera connessione | `ModelsPage.tsx:576` (solo `remove`); nessun campo enabled nel form |
| P5 [C] | **Import dal catalogo non conserva il contesto**: dopo il salvataggio si va a `/models`, la Discovery perde filtri/posizione; la connessione non è precompilata | `ModelDiscoveryPage.tsx:275,316`; `ModelFormPage.tsx:655` (`navigate('/dashboard/models')`). Riprodurre T2 con 3 modelli |
| P6 [C] | **Form modello molto lungo** (1082 righe, 5 sezioni, tier, limiti): per cambiare un prezzo si attraversa tutto il form | `ModelFormPage.tsx:694-857`. Riprodurre T3 |
| P7 [B] | **Tabella larga su telefono**: connessioni `minWidth:700` + colonne azioni; modelli ha 10 colonne; a 390 px scorrimento orizzontale e icone-azione piccole | `ConnectionsPage.tsx:~84`; `ModelsPage.tsx:505-515`. Confermato: a 1280 px la tabella modelli è tagliata a destra (colonna CACHE fuori schermo, `models-1280.png`); a 390 px la tabella connessioni è tagliata (colonna PROVIDER, `connections-390.png`) |
| P8 [B] | **Accessibilità**: righe cliccabili `<tr onClick>` senza ruolo/tabindex, quindi non raggiungibili da tastiera; azioni solo icona con `title` (nessun `aria-label`); intestazioni ordinabili `<th onClick>` non focalizzabili; stato connessione solo colore+testo piccolo; tab come bottoni senza `role="tab"` | `ConnectionsPage.tsx:~99-103,~128`; `ModelsPage.tsx:394,437-438,524,562-576` |
| P9 [C] | **Azioni con effetti diversi nella stessa riga** (test, conformance, clona, modifica, elimina) senza raggruppamento: 5 icone adiacenti, elimina a fianco di modifica | `ModelsPage.tsx:562-576` |
| P10 [C] | **Salute separata dall'albero**: lo stato di un modello si vede in un tab diverso dalla lista che lo gestisce | `ModelsPage.tsx:144,437` |

## 4. Soluzione proposta: vista ad albero (invariata la logica)

Principio: **una sola pagina «Providers & Models»** con albero connessione → modelli, azioni inline. Rotte, API, permessi, form esistenti restano; cambia solo la composizione.

```
┌ Providers & Models ────────────── [+ Provider] [Catalogo] [ricerca…] ┐
│ ▾ ● OpenAI "Principale"  https://api.openai.com   3 modelli  ✔ ok    │
│     [Modifica] [Disattiva] [+ Modello] [Importa da catalogo]          │
│   ├ gpt-4o        $2.5/$10  ctx 128k  ✔ conformance  ● ok   ⋯ menu   │
│   ├ gpt-4o-mini   $0.15/$0.6 ctx 128k ✔              ● ok   ⋯ menu   │
│   └ o3            $2/$8     ctx 200k  —              ◌ cooldown 40s  │
│ ▸ ○ Anthropic "Team" (disabilitata)                    2 modelli      │
│ ▸ ● Ollama locale                                      0 modelli      │
└────────────────────────────────────────────────────────────────────────┘
⋯ menu riga: Modifica · Clona · Test · Conformance · Elimina (separato)
Clic su riga → pannello laterale (drawer) con i 4 gruppi del form: Identità / Prezzi / Capabilities / Limiti
Telefono (390 px): albero a una colonna, la riga modello diventa scheda
  (id + 2 metriche + menu ⋯); drawer a tutto schermo.
```

Cosa cambia: composizione della pagina, riga modello con salute accorpata, azioni raggruppate, import dal catalogo **per connessione** (provider+connessione precompilati, si resta nel catalogo dopo il salvataggio), vista salute integrata nella riga (il tab resta per il dettaglio).

### Flussi prima/dopo e passaggi (AC3)

| # | Compito | Prima | Dopo | Come |
|---|---|---|---|---|
| T1 | Provider + modelli | 8 (+4/modello) | 5 (+2/modello) | «+ Provider» → salva → resta nell'albero con nodo aperto → «+ Modello» (connessione precompilata) → drawer → salva |
| T2 | Import dal catalogo | 6 (+4/modello) | 4 (+1/modello) | «Importa» sul nodo → selezione multipla nel catalogo → conferma; resta nel catalogo |
| T3 | Cambio prezzo/capabilities | 5 | 3 | clic riga → drawer sezione Prezzi → salva (modifica inline per il solo prezzo: opzionale, 2) |
| T4 | Disattivare un modello | 4 (distruttivo) | 2 | menu ⋯ → «Disattiva» (richiede campo `enabled` sul modello: vedi rischi) |
| T5 | Cosa usa una connessione | 3 (+3 salute) | 1 | espandere il nodo: modelli, prezzi, salute visibili |
| T6 | Connessione di un modello | 5 | 0 | è il genitore nell'albero |

### Invarianti

- **API e logica**: nessuna modifica a routing, endpoint, calcolo costi, conformance. L'albero usa `getConnections` + `getModels` già esistenti, raggruppando lato client per `connection`.
- **Permessi**: senza `connections:read` si mostra la lista modelli piatta raggruppata per provider (come oggi); senza `model:write`/`connections:manage` le azioni sono nascoste o in sola lettura con il motivo. Attenzione: le liste (`ConnectionsPage`, `ModelsPage`) controllano i permessi, ma i form `ModelFormPage` e `ConnectionFormPage` no (voce «Permissions» di `QUALITY-DEBT.md`): il drawer riusa quei form, quindi il controllo va costruito, non ereditato «come oggi».
- **Segreti**: nessun campo nuovo; chiavi/token restano **non mostrati**, come in `redactModelSecrets` e nel form connessione attuale. La vista non aggiunge nulla di sensibile.
- Rotte attuali mantenute (redirect `connections` e `models` verso la nuova vista), CLI invariata.

### Rischi

1. T4 richiede un campo `enabled` per modello (modifica a API/schema: additiva, opzionale, default true). Da decidere se includerlo o limitarsi alla disattivazione della connessione.
2. Albero con molte connessioni/modelli: serve ricerca, espansione persistente (localStorage) e virtualizzazione solo oltre ~200 righe.
3. Regressione dei test esistenti delle 4 pagine (ModelsPage 93 test): vanno migrati, non riscritti da zero.
4. Accessibilità del pattern albero (`role="tree"`, frecce da tastiera): va fatto bene, o è peggio di una tabella.

## 5. Alternative

| | Descrizione | Pro | Contro |
|---|---|---|---|
| **A** albero unico connessione→modelli (sez. 4) | pagina nuova, drawer | risolve P1-P5,P10; passaggi T1 8→5, T5 3→1 | più lavoro; migrazione test; pattern albero accessibile da curare |
| **B** tabella modelli raggruppata per connessione, filtro persistente | si tiene `ModelsPage`, si aggiungono righe-gruppo con azioni connessione | costo basso, riuso della tabella e test | niente drawer: P6 resta; mobile resta con 10 colonne (P7) |
| **C** miglioramenti incrementali | conteggio modelli e salute in connessioni, connessione precompilata da Discovery, `aria`/tastiera, ritorno a Discovery | rischio minimo, rilasciabile subito | non elimina il rimbalzo P1: due sezioni restano |

**Raccomandazione**: **C subito** (sotto-item 1, sono correzioni a basso rischio che servono anche ad A), poi **A** a fasi. B scartata: dà metà del beneficio di A con metà del costo ma lascia P6/P7, e produrrebbe lavoro da rifare per A.

## 6. Sotto-item di implementazione proposti (da creare in Backlog «Da decidere»)

1. **Quick win (C)**: conteggio modelli e salute nella lista connessioni; connessione precompilata e ritorno a Discovery dopo il salvataggio; correzioni accessibilità (tastiera righe, `aria-label` azioni, `role=tab`). Dashboard.
2. **Vista albero in sola lettura**: nuova pagina connessioni→modelli con salute, ricerca, espansione persistente, layout 390/1280 px, permessi come oggi. Dashboard.
3. **Azioni inline e drawer**: menu ⋯ per riga, drawer di modifica con le sezioni del form esistente, + Modello dal nodo. Dashboard.
4. **Import dal catalogo per connessione**: selezione multipla, resta nel catalogo. Dashboard.
5. **Disattivazione modello**: campo `enabled` opzionale (API + shared) rispettato dal routing, toggle in albero, `routerly model` CLI (`enable/disable`). Service + CLI + Dashboard — **richiede decisione di Carlo** (rischio 1).
6. **Migrazione test e redirect rotte, documentazione**. Dashboard.

Impatto CLI: solo il sotto-item 5; gli altri non toccano la CLI.

## 7. Cosa serve da Carlo

Conferma di: (a) raccomandazione C poi A; (b) sì/no al campo `enabled` per modello; (c) creazione dei sotto-item 1-6 (creati in Plane come sotto-item di ROUT-642, Backlog «Da decidere»).

## 8. Screenshot raccolti (build 5d18c346, box 192.168.1.31)

In `docs/analisi/ROUT-642/`, a 1280 px e 390 px: `connections`, `connections-new`, `models`, `models-health`, `models-new`, `models-discover` (rotte `/dashboard/connections`, `/dashboard/connections/new`, `/dashboard/models`, `/dashboard/models?tab=health`, `/dashboard/models/new`, `/dashboard/models/discover`).
Esiti: P7 confermato (layout), P8 confermato (DOM: righe cliccabili senza `tabindex`/`role`). P1, P4, P5, P6 (e P2, P3, P9, P10) restano **[C]**: percorsi multi-passaggio ricostruiti dal codice, non registrati in browser; la verifica di dettaglio avviene nel sotto-item di implementazione corrispondente.

## 9. Confronto con DESIGN.md, ARCHITECTURE.md, QUALITY-DEBT.md (richiesta di Carlo del 13/11/2026)

I tre file sono in `release/0.6.1` (non erano nella base di questo branch: letti dopo l'integrazione). Il sotto-item che implementa A deve portare questa decisione nel proprio piano.

### Decisione (formato DESIGN §2 passo 5)
- **Bisogno**: gestire provider e modelli come un'unica gerarchia (connessione → modelli) senza cambiare sezione.
- **Vicini/gemelli**: pagine entità con tab su rotte annidate (inventario DESIGN §4, «Structure»); `ConnectionsPage`, `ModelsPage`, `ModelDiscoveryPage`; selettori con `modelOptions()`. **Non sono riferimento** per l'aspetto indicato dal registro: tab su query string in `ModelsPage` (`?tab=health`, voce «Tabs»), form senza controllo permessi (voce «Permissions»), capabilities con select grezze (voce «Model form › Capabilities»), errori silenziosi nei caricamenti (voce «Silent errors»).
- **Opzioni**: A albero unico, B tabella raggruppata, C miglioramenti incrementali; A rimuove le due liste, B/C estendono l'esistente.
- **Principio decisivo**: DESIGN 3 (una sola fonte per dato/azione: oggi connessione→modelli vive in due pagine) e 10 (accessibilità) prima di 9 (meno è meglio); per questo C subito (corregge senza aggiungere concetti) e A dopo.
- **Riuso**: `getConnections`/`getModels`, form esistenti nel drawer, `ConfirmDialog`, `Toggle`/`TriStateToggle` (ROUT-306), `modelOptions()`. **Rimosso/migrato** (sotto-item 6, non solo redirect): le due liste `ConnectionsPage` e `ModelsPage` (le pagine form e Discovery restano); il tab Salute su query string diventa parte della vista (rotte annidate); i link-filtro `?connection=`.

### Controlli di DESIGN §5 e ARCHITECTURE §5 applicabili alla proposta
| Tema | Esito per la proposta | Azione richiesta ai sotto-item |
|---|---|---|
| Fonte unica (D3, A2) | l'albero sostituisce due liste: nessun secondo punto di verità solo se le liste vengono rimosse | sotto-item 6 rimuove le liste; i dati che l'altra vista mostrava (n. modelli, salute, etichetta connessione) vanno nel nodo |
| Stati onesti (D5, A5) | prezzo 0 oggi indistinguibile da «non noto» (voci «Decision models», «Virtual upstream models»); salute non misurata ≠ ok | la riga usa `listedPrice` di `shared` e uno stato «non noto» distinto; disattivata ≠ in errore ≠ non verificata (testo e icona, non solo colore) |
| Controllo adatto al valore (D6) | `enabled` è un booleano → `Toggle`; capabilities a tre stati → `TriStateToggle`, non le sette select del form attuale | il drawer adotta i componenti condivisi, non copia il form com'è |
| Nulla di inutilizzabile (D7, A7, A13) | form senza controllo permessi (vedi sez. 4, Permessi); modulo disattivato: l'albero non deve dare errori | controllo permessi nei form riusati; prova con utente in sola lettura, nessuna richiesta fallita nel log di rete |
| Accessibilità (D10) | `role="tree"` è rischioso (rischio 4); alternativa più semplice: righe con pulsante `aria-expanded`, tab reali, azioni con nome accessibile | decidere nel sotto-item 2 con prova da tastiera; stessa voce «Accessibility» del registro |
| Parità tra superfici (A3) | la dashboard cambia solo composizione, ma `enabled` richiede API + CLI + dashboard + docs | sotto-item 5: stessi nomi e permesso su service, CLI (`model enable/disable`), dashboard, `docs/api`, `docs/cli`, `docs/dashboard` |
| Dati e migrazione (A6) | `enabled` è un campo nuovo in `models.json`: default `true` esplicito, migrazione idempotente con `backupConfigFile()`, prova su dati di versioni precedenti | sotto-item 5; il routing deve ignorare i modelli disattivati |
| Identità (A4) | raggruppare per `connection` usa l'id stabile, non l'etichetta; le voci «Model ids», «Duplicate connections», «Connection schema» dicono che esistono duplicati e id come `provider/model/model` | l'albero li mostra così come sono (non li nasconde né fonde); l'item dell'identificatore ha precedenza sulla migrazione degli id, non sulla vista |
| Errori (A8) | nessuna nuova rotta tranne `enabled`: se aggiunta usa il contratto con `fields[]`; le liste devono mostrare gli errori di caricamento (voce «Silent errors») | sotto-item 2 e 5 |
| Testo e docs (D9, A12) | tutti i testi traducibili (anche nodi e azioni nuovi); schermata nuova registrata in `docs/dashboard` con gemello e permessi; CHANGELOG | sotto-item 6 |
| Schermata reale in tema scuro e chiaro, tabella controllo/gemello | non applicabile a questa analisi (solo documento); gli screenshot disponibili sono in sez. 8 | obbligo dei sotto-item 2-4 |

### Voci da aggiungere al registro, con evidenza
Non scritte in `QUALITY-DEBT.md`: l'item deve toccare solo il documento (AC5). Le riporta Carlo o il primo sotto-item.
- **Dashboard — Providers/Models**: due liste per la stessa gerarchia, nessun n. modelli/salute nella lista connessioni, link-filtro `?connection=` (P1-P3). Evidenza: codice (`App.tsx:158-159`, `ModelsPage.tsx:156,201`), non riprodotta in browser. Stato: da verificare.
- **Dashboard — larghezza tabelle**: tabella modelli a 10 colonne tagliata a 1280 px, connessioni tagliata a 390 px. Evidenza: `docs/analisi/ROUT-642/models-1280.png`, `connections-390.png` (P7, riprodotto). Stato: open.
- **Dashboard — righe cliccabili**: `<tr onClick>` senza `tabindex`/`role`, azioni solo icona senza `aria-label`. Evidenza: controllo DOM sulla build 5d18c346 (P8, riprodotto). Stato: open (si aggiunge a «Accessibility»).
- **Modelli — nessun campo `enabled`**: l'unico modo per escludere un modello è eliminarlo (P4). Evidenza: codice (`ModelsPage.tsx:576`, nessun campo nel form). Stato: da verificare.

### Controlli «non disponibili» (DESIGN §7 / ARCHITECTURE §7)
- Verifica dei percorsi T1-T6 su build installata in questa fase: **non disponibile** (nessuna box assegnata alla sessione di sviluppo, vedi sez. 0). Fatto a mano: lettura del codice con file:riga e prove di P7/P8 in sez. 8.
- Copia dei dati di test senza credenziali (voce del registro): **non disponibile**; non serve a un documento.

## 10. Esito (ROUT-770, 23/11/2026)

Le sezioni 4 e 6 descrivono il disegno iniziale (pagina unica con drawer e redirect verso di essa), poi superato. Realizzato: albero come lista di connessioni più sottopagina `/dashboard/connections/:id` con azioni visibili, form su pagina propria (ROUT-835); Models resta vista trasversale di modifica multipla con scheda Health, senza azioni sul singolo modello (ROUT-839). Nessuna rotta di v0.6.0 è stata rimossa, quindi non servono redirect nuovi; `/dashboard/health` e `/dashboard/instances` esistenti sono coperti da test in `App.test.tsx`.
