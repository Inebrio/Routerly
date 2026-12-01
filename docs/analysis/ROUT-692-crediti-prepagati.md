# Analisi: saldo, consumo e ricariche dei crediti prepagati dei provider (ROUT-692)

Data di consultazione e prove: **2026-11-17**. Solo analisi, nessuna modifica al codice di prodotto.
Convenzione: ciò che non è stato verificato su fonte ufficiale o con prova reale è marcato **NON VERIFICATO**.
Prove in `/opt/routerly/evidence/ROUT-692/` (nessuna credenziale; le chiavi sono state lette da `rtr secrets` e usate solo in memoria).

## 1. Esistente (letto)

- `docs/analysis/provider-limits.md` (ROUT-684): limiti di sessione/periodo, `ProviderLimit`, snapshot da intestazioni.
- ROUT-570: `ProviderQuotaSource` per connessione, finestre con unità/limite/residuo/reset/data lettura/origine (`provider | header | dichiarato | misurato`), scadenza con degradazione alla fonte successiva, `quota_source`/`stale` nel trace, cache e frequenza massima configurabili, credenziali solo quelle della connessione.
- `modules/budget`: i `Limit` interni sommano i `UsageRecord` locali; `cost` può essere `null` (sconosciuto). QUALITY-DEBT: costi sconosciuti riportati come 0 (da non replicare).
- `modules/notifications` con causa `budget.threshold_reached`.
- Nessun codice legge saldi o ricariche dei provider (`grep credits|balance|prepaid` nel service: nessun riscontro pertinente).

## 2. Matrice per provider

"Prepagato" = il costo scala da un saldo in valuta da ricaricare. Provider censiti: quelli con descrittore in `packages/service/src/modules/provider` e quelli già citati in ROUT-684/ROUT-570.

| Provider | Prepagato | API di saldo | Spesa/ricariche | Ambito | Permesso | Unità e granularità | Aggiornamento / limiti | Evidenza |
|---|---|---|---|---|---|---|---|---|
| DeepSeek | sì | `GET https://api.deepseek.com/user/balance`: `is_available`, `balance_infos[]{currency CNY\|USD, total_balance, granted_balance, topped_up_balance}` | nessun endpoint di spesa o ricariche documentato | account (tutte le chiavi condividono il saldo) | la stessa chiave di inferenza | valuta CNY/USD, decimali come stringa; `granted` (promozioni, con scadenza) separato da `topped_up` | frequenza **non documentata**; nessun limite dichiarato | **Prova reale** `deepseek-balance.txt`: HTTP 200, USD, total 6.47 = topped_up 6.47, granted 0.00. Fonte https://api-docs.deepseek.com/api/get-user-balance |
| OpenRouter | sì | `GET /api/v1/credits`: `data.total_credits` (acquistati), `data.total_usage` (usati); saldo = differenza | solo totali cumulati, nessun elenco ricariche | account/organizzazione | **chiave di gestione**; chiave normale → 403 "Only management keys can perform this operation." | "credits", valuta non specificata nella pagina (**NON VERIFICATO** se 1 credito = 1 USD) | frequenza **non documentata**; 401/403/500 | **Credenziali di prova indisponibili**: nessuna chiave. Provato solo `openrouter-credits-nokey.txt` → 401 senza autenticazione (l'endpoint esiste). Fonte https://openrouter.ai/docs/api/api-reference/credits/get-credits. In più `GET /api/v1/key` (chiave singola): `limit`, `limit_remaining`, `usage_*` (ROUT-684, solo documentazione) |
| Ollama Cloud | piani + crediti | `GET /api/balance` (crediti inclusi e acquistati), `GET /api/usage?range=24h\|7d\|30d` (richieste, token, costo) | uso con ritardo ("new usage may take time to appear"); ricariche non documentate | account, e team per gli admin | chiave API come Bearer | unità **non specificate** | ritardo non quantificato | **Credenziali indisponibili** (nessuna chiave Ollama; l'host locale è spento). Solo documentazione https://docs.ollama.com/cloud/usage.md |
| Anthropic API (Console) | sì (crediti Console) | **nessun endpoint del saldo residuo** documentato. Esistono `GET /v1/organizations/cost_report` (USD, solo bucket `1d`, esclusa la Priority Tier) e `usage_report/messages` (`1m`/`1h`/`1d`) | spesa storica sì, ricariche no | organizzazione; filtri per workspace/chiave | **Admin API key** (`sk-ant-admin01-…`) o OAuth `org:admin`; chiavi di workspace non funzionano; non disponibile per account Console individuali senza organizzazione né per Team claude.ai | USD, centesimi come stringa | dato tipicamente entro 5 minuti; polling consigliato max 1/min | **Prova reale** `anthropic-cost-report.txt`: la chiave API normale ottiene HTTP 401 "The Admin API requires an Admin API key or an organization-scoped API key." Chiave admin indisponibile. Fonte https://platform.claude.com/docs/en/manage-claude/usage-cost-api |
| OpenAI API | sì (crediti prepagati) | **nessun endpoint pubblico del saldo**. `GET /v1/organization/costs` fornisce la spesa; `GET /v1/dashboard/billing/credit_grants` (legacy) richiede sessione browser | spesa sì; ricariche no | organizzazione/progetto | scope `api.usage.read` (chiave admin o con scope) | USD, bucket giornalieri (**NON VERIFICATO** nella pagina ufficiale, non raggiungibile: 403) | **NON VERIFICATO** | **Prove reali** `openai-costs.txt`: HTTP 403 "Missing scopes: api.usage.read"; `openai-credit-grants.txt`: HTTP 403 "must be made with a session key (…only from the browser)". Chiave admin indisponibile |
| Z.ai (GLM) | crediti/pacchetti | **NON VERIFICATO** (solo pagina billing, nessuna API trovata) | — | account | — | — | — | Nessuna chiave. Rimando a ROUT-684 §3 |
| Mistral, Google Gemini, Azure OpenAI, Bedrock, Vertex, xAI, Groq, Together, Fireworks, Cerebras, Perplexity, Cohere | per lo più **post-pagato** (fatturazione a consuntivo con tetto) o prepagato non esposto | **NON VERIFICATO**: nessuna API di saldo verificata | — | — | — | — | — | Nessuna credenziale; non censiti come prepagati effettivamente usati. Verifica demandata ai work item |
| Piani abbonamento (Claude Pro/Max, ChatGPT, Copilot) | no (quota, non saldo monetario) | fuori ambito: sono finestre di quota (ROUT-570/ROUT-684); "crediti di utilizzo extra" non hanno API pubblica (**NON VERIFICATO**) | — | — | — | — | — | Nota ToS ROUT-570: niente endpoint non documentati con credenziali di abbonamento |

**Credenziali o dati di prova indisponibili:** OpenRouter (chiave di gestione), Anthropic (chiave admin), OpenAI (chiave admin/scope), Ollama Cloud, Z.ai, tutti gli altri. L'unico saldo autorevole letto dal vivo è DeepSeek. Anche per il 401/403 ottenuti vale che la restrizione è l'esito atteso e documentato: **la chiave di inferenza già presente nella connessione NON basta** per OpenRouter, Anthropic e OpenAI; serve una seconda credenziale (chiave admin/gestione) che l'operatore deve fornire apposta.

### Lettura trasversale

- Solo **due** provider verificati/documentati danno un saldo residuo con la chiave di inferenza o una chiave dedicata di sola lettura: DeepSeek (provato), Ollama Cloud (documentato). OpenRouter lo dà con chiave di gestione (documentato, non provato).
- Anthropic e OpenAI espongono la **spesa** (storico, con ritardo, credenziali admin) ma **non il saldo residuo**: il saldo si può solo stimare da uno snapshot dell'operatore.
- Nessun provider verificato espone l'elenco delle **ricariche** in modo documentato; per OpenRouter si deduce dall'aumento di `total_credits`.
- Intestazioni di risposta (ROUT-684): nessun provider verificato riporta il saldo monetario nelle intestazioni.

## 3. Tre modi di conoscere il saldo e relativi limiti

1. **Autorevole**: letto dal provider (DeepSeek, OpenRouter, Ollama). Vale alla data della lettura; invecchia con la spesa successiva.
2. **Stimato**: `saldo(t) = snapshot.valore + Σ ricariche(t_snap, t] − Σ costo Routerly(t_snap, t]`. Snapshot = ultimo valore autorevole o inserito a mano. Per Anthropic/OpenAI è l'unica via; la spesa storica del provider (cost report) può sostituire la somma locale per ridurre l'errore, ma richiede chiave admin.
3. **Indeterminabile**: nessuno snapshot, oppure costi sconosciuti (`cost = null`) in quantità tale da non limitare l'errore. Si mostra solo la **spesa osservata** e il numero di chiamate senza costo; mai un saldo, mai 0.

Fonti di errore della stima (quantificate dove possibile):

| Fonte | Direzione dell'errore | Misura / mitigazione |
|---|---|---|
| Uso fuori Routerly (stessa chiave/account usato da altri client) | stima **troppo alta**, illimitata | Riconciliazione con snapshot; mostrare "spesa esterna" = stima − letto (esempio §4). |
| Portafoglio condiviso da più connessioni (DeepSeek: tutte le chiavi; OpenRouter: tutte le chiavi dell'account) | ogni connessione vede solo la propria spesa → stima troppo alta | Ambito del saldo = account, non connessione: un solo registro per account; le connessioni dichiarano l'`accountId`. Senza dichiarazione: ogni connessione ha il proprio saldo, marcato "ambito non confermato". |
| Doppio conteggio (stesso costo in più connessioni o ritentativi) | stima troppo bassa | Conteggiare solo il costo della risposta effettivamente fatturata (un `UsageRecord` per chiamata riuscita); i fallback che non producono costo non sommano. |
| Fatturazione in ritardo (Anthropic ~5 min, Ollama senza soglia) | lo snapshot più recente esclude spesa recente | Confrontare snapshot e stima solo dopo una finestra di assestamento per provider; mostrare l'età. |
| Tariffe diverse (listino Routerly ≠ addebito: cache, batch, priority, sconti) | segno variabile | Il costo Routerly è una stima; riconciliare con spesa del provider dove c'è. |
| Promozioni/crediti concessi con scadenza (`granted_balance`) | stima troppo alta dopo la scadenza | Tenere separati `granted` e `topped_up` quando il provider li separa; la scadenza è un evento. |
| Ricariche automatiche, rettifiche, rimborsi | salti nel saldo | Registro eventi: ricarica manuale o rilevata (salto positivo dello snapshot autorevole); rettifica = evento con motivo. |
| Costo sconosciuto riportato come 0 (debito registrato) | stima troppo alta | Non usare 0: `null` conta come "chiamata senza costo" e degrada l'affidabilità. |

## 4. Esempio numerico riproducibile

Script: `/opt/routerly/evidence/ROUT-692/riconciliazione.mjs` (output `riconciliazione-out.txt`). Importi in USD.

| Esito | Dati | Risultato |
|---|---|---|
| **Autorevole** | DeepSeek `GET /user/balance` (prova reale `deepseek-balance.txt`) | `total_balance` 6.47, `granted` 0.00, `topped_up` 6.47; origine `provider`, nessuna stima |
| **Stimato** | snapshot manuale 100.00 a t0; spesa Routerly 12.40 (t2); **ricarica +50.00** (t3); spesa Routerly 7.60 (t5) | a t10: 100 + 50 − 12.40 − 7.60 = **130.00**, origine `stimato`, affidabilità media, età = t10 − t0 |
| **Riconciliazione con spesa fuori Routerly** | a t10 nuovo snapshot autorevole = 117.00 | delta 130.00 − 117.00 = **13.00 di spesa esterna**: il nuovo snapshot sostituisce la stima (`nuovo_snapshot 117.00 @ t10`), la ricarica resta nel registro, i 13.00 sono registrati come evento «spesa non attribuita a Routerly», visibili e non cancellati |
| **Indeterminabile** | nessuno snapshot; costi 3.10, `null`, 2.20 | saldo **non disponibile**; spesa osservata 5.30; 1 chiamata senza costo |

Comportamento previsto in riconciliazione: (1) uno snapshot autorevole più recente prevale sulla stima e azzera la deriva; (2) se `letto > stima` (ricarica non registrata) si propone un evento «ricarica rilevata» di importo pari al delta, confermabile dall'operatore; se `letto < stima` il delta è «spesa esterna»; (3) la stima riparte dal nuovo snapshot; (4) il delta cumulato per connessione/account è mostrato come indicatore di qualità della stima (un delta alto e ripetuto = l'account è usato anche altrove).

## 5. Opzioni di progetto (metodo ARCHITECTURE §2)

Bisogno: saldo residuo, ritmo e avviso prima dell'esaurimento per connessioni prepagate.

- **A. Estendere `ProviderQuotaSource` (ROUT-570)** con un valore di tipo *saldo monetario* e un registro di eventi (ricarica, rettifica, snapshot). Riusa: ordine delle fonti, scadenza e degradazione, `quota_source`/`stale`, cache e frequenza di lettura, credenziali della connessione, configurazione API/CLI/dashboard. La differenza di semantica (valuta, saldo non ciclico, ricariche) è un tipo di valore nella stessa astrazione, non una seconda.
- **B. Concetto separato `CreditBalance`.** Semantica pulita, ma duplica fonti, scadenza, degradazione, trace e configurazione.
- **C. Solo stima locale.** Piccola, nessuna credenziale in più, ma errata appena l'account è usato altrove e senza correzione.

**Decisione: A**, con un'avvertenza di confine: il saldo **non** è una finestra di quota (nessun reset, nessun ciclo): in ROUT-570 va modellato come variante `kind: 'balance'` accanto alle finestre, non forzato in `window`. Principio decisivo: un solo meccanismo per "cosa dice il provider sul mio consumabile" (ARCHITECTURE: estendere l'esistente prima di creare). Distinzione da mantenere nel prodotto: **saldo presso il provider** (questo documento) ≠ rate limit/quote a finestra (ROUT-570/684) ≠ budget interni Routerly (`modules/budget`, tetto scelto dall'operatore). Nessuno dei tre sostituisce gli altri e la UI non li mescola nella stessa barra.

Cosa diventa inutile o va rimosso: nessun codice esistente; il pezzo da NON costruire è un campo "saldo" libero sul modello o sulla connessione.

## 6. Raccomandazione

**Fonti** (ordine, come ROUT-570): (1) lettura del provider, solo dove verificata: DeepSeek (provato), poi OpenRouter e Ollama Cloud dopo prova con credenziale reale; (2) snapshot inserito dall'operatore (valore, data, nota); (3) stima = snapshot + ricariche − spesa Routerly; (4) nessun saldo: solo spesa osservata. Anthropic e OpenAI: partono dal livello 2; la lettura della spesa con chiave admin è un'opzione disattivata per default, con credenziale separata (non la chiave di inferenza), cifrata e fuori da log/trace.

**Calcolo**: formula §3; ricariche e rettifiche come eventi immutabili con timestamp, importo, origine (`manuale | rilevata`); costo `null` = chiamata senza costo, mai 0; valuta esplicita per ogni saldo (niente conversione implicita).

**Presentazione**: per connessione/account un valore con (a) importo e valuta, (b) **provenienza** (`provider | snapshot | stimato | non disponibile`), (c) **ambito** (account/organizzazione/progetto/chiave, "non confermato" se non dichiarato), (d) **timestamp** della lettura e **età**, (e) **affidabilità** (alta = provider letto da meno di TTL; media = stima con snapshot recente; bassa = stima vecchia o delta di riconciliazione alto), (f) ritmo di consumo (spesa/giorno media mobile su 7 giorni) e **tempo stimato all'esaurimento** = saldo / ritmo, mostrato solo con affidabilità ≥ media e come intervallo, mai per "non disponibile". Dati vecchi: il valore resta visibile ma marcato "stale" (stesso `stale` del trace) e il tempo all'esaurimento sparisce. Dati mancanti: stato esplicito "saldo non disponibile" con la spesa osservata, mai 0 né barra vuota.

**Avvisi**: soglie su saldo assoluto e su tempo all'esaurimento (es. < 7 e < 2 giorni), riusando `modules/notifications` con una nuova causa `credit.threshold_reached` accanto a `budget.threshold_reached` (non sovraccaricare quella del budget). Nessun avviso sulla base di un dato "bassa affidabilità" senza dirlo nel messaggio; un avviso distinto «saldo non verificato da N giorni». Un 402/`insufficient_quota` dal provider è il segnale certo di esaurimento: azzera lo stima e genera l'avviso critico (da coordinare con la classificazione errori di ROUT-684).

**Costi operativi e permessi**: una lettura per account con cache (DeepSeek/OpenRouter/Ollama: TTL iniziale 5 min, minimo configurabile); le credenziali admin/gestione sono una seconda credenziale scelta dall'operatore, consapevole dell'ampiezza dei permessi (OpenRouter management key e Anthropic Admin key sono potenti: mostrare l'avviso in configurazione e documentare il permesso minimo). Nessuno scraping di sessioni web (decisione ROUT-570).

**Dashboard e CLI** (da coprire nei work item): scheda per connessione con saldo, provenienza, età, ritmo, tempo all'esaurimento, azioni «Inserisci snapshot» e «Registra ricarica»; CLI `routerly credits list|show|snapshot|topup`; stati da gestire: nessun dato, stale, errore di lettura, ambito non confermato, tema chiaro/scuro.

## 7. Legame con ROUT-570 e work item successivi

ROUT-570 fornisce `ProviderQuotaSource`, la catena delle fonti e la degradazione; questo lavoro aggiunge il tipo di valore `balance`, il registro eventi e la riconciliazione. Il catalogo fonti di ROUT-570 (AC2) deve includere la colonna "saldo" della matrice §2 (la lettura DeepSeek già provata). Da creare in Backlog «Da decidere» (`rtr subitem`):

1. Tipo `balance` in `ProviderQuotaSource` e registro eventi (snapshot, ricarica, rettifica), schema condiviso e migrazione retrocompatibile (dipende da ROUT-570).
2. Lettore DeepSeek `/user/balance` con cache, TTL, degradazione e `stale` (prima fonte autorevole, provata).
3. Lettori OpenRouter (`/credits`, `/key`) e Ollama Cloud (`/api/balance`) con prova reale (richiede una chiave di gestione OpenRouter e una chiave Ollama).
4. Stima e riconciliazione: formula, delta come spesa esterna/ricarica rilevata, ambito account condiviso tra connessioni, costo `null` ≠ 0.
5. Lettura opzionale della spesa Anthropic (Admin key) e OpenAI (`api.usage.read`) per rifinire la stima (opzionale, disattivata, credenziale separata).
6. Dashboard + CLI: scheda saldo, ritmo, tempo all'esaurimento, inserimento snapshot e ricariche.
7. Avvisi `credit.threshold_reached` + gestione 402/`insufficient_quota`, con deduplica.

## 8. Evidenze e sicurezza

- `deepseek-balance.txt`, `openai-costs.txt`, `openai-credit-grants.txt`, `anthropic-cost-report.txt`, `openrouter-credits-nokey.txt`, `riconciliazione.mjs`, `riconciliazione-out.txt`.
- Il saldo DeepSeek (6.47 USD) è un dato dell'account di prova di Carlo: non è una credenziale. Ricerca di segreti sui file: nessuna corrispondenza.
- Sola lettura (GET); nessuna spesa generata; chiavi mai scritte su file.
