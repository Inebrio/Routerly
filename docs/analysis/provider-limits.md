# Analisi: limiti di sessione e di periodo dei provider (ROUT-684)

Data di consultazione di tutte le fonti: **2026-11-12**. Solo analisi: nessuna modifica al codice.
Convenzione: ciò che non è stato verificato su fonte ufficiale o con prova reale è marcato **NON VERIFICATO**.

## 1. Stato attuale di Routerly (letto dal codice)

- `Limit` (`packages/shared/src/types/config.ts`): `metric` ∈ cost, calls, input_tokens, output_tokens, total_tokens; `windowType` `period` (calendario: hourly, daily, weekly ISO lunedì, monthly, yearly) o `rolling` (N secondi…mesi, mese = 30 giorni); `value`. Modalità `limitsMode` replace/extend/disable per router, token, candidato.
- `budget.ts`: il consumo è ricalcolato sommando i `UsageRecord` locali nella finestra. Le finestre calendario usano il fuso orario del processo (`setHours`), nessun fuso configurabile.
- Policy `rate-limit`: conta le chiamate recenti (default 1 minuto) e penalizza/esclude solo modelli con limite `calls`. Policy `budget-remaining`: punteggio = minimo headroom tra i limiti del modello. Policy `health`: error rate con decadimento e circuit breaker.
- Nessun modulo legge intestazioni di rate-limit dei provider né endpoint di utilizzo; `classifier.ts`/`store.ts` in `resilience` gestiscono solo errori e `retry-after`.
- Limiti noti del modello attuale: una sola finestra "inizio alla prima richiesta" non esiste; nessun limite condiviso tra modelli; nessun contatore per connessione/chiave; il contatore è solo locale (una sola istanza, nessuna sincronizzazione).

## 2. Censimento provider e limiti

| Provider | Tipo finestra | Unità | Valori | Reset | Allo scadere | Fonte |
|---|---|---|---|---|---|---|
| Anthropic API | token bucket continuo (rifornimento graduale), per org e per workspace; tetto di spesa mensile | RPM, ITPM (solo token non in cache), OTPM; spesa USD | Tier Start/Build/Scale; es. Sonnet 5.5 Start 4.000 RPM / 2M ITPM / 400k OTPM, Scale 13.000 / 10M / 2M. Tetto spesa 500 / 1.000 / 200.000 USD | Bucket: continuo. Spesa: 00:00 UTC del 1° del mese | 429 `rate_limit_error` con `retry-after` (non sempre); tetto spesa: 429 `enforced_spend_limit_reached` senza `retry-after`; tetto auto-impostato: 400 `invalid_request_error`; anche "ramp limit" (`ramp_limit_exceeded`) | https://platform.claude.com/docs/en/api/rate-limits |
| Anthropic piani Claude (Pro/Max/Team) | sessione di 5 ore che parte dal primo messaggio + limite settimanale con reset fisso per account (alcuni piani con limite settimanale separato per Fable) | quota di uso non documentata in unità pubbliche | **valori numerici NON PUBBLICATI** | sessione: 5 h dopo il primo messaggio; settimana: orario fisso per account | stop fino al reset, oppure continua con crediti di utilizzo extra se attivati; condiviso tra claude.ai, Claude Code, Desktop | https://support.claude.com/en/articles/11647753-how-do-usage-and-length-limits-work |
| OpenAI API | per organizzazione e progetto, per modello; alcuni modelli condividono un limite | RPM, RPD, TPM, TPD, IPM | Tier Free/Build/Launch/Grow; es. Build 5.000 RPM, Launch 10.000 RPM, Grow 15.000 RPM; spesa mensile 100 / 500 / 5.000 / 200.000 USD | per minuto/giorno (scala breve) | 429 `rate_limit_error`; `slow_down` se la rampa è troppo rapida; 503 `server_is_overloaded`; errori di quota/billing non vanno ritentati | https://developers.openai.com/api/docs/guides/rate-limits |
| GitHub Copilot | calendario mensile | richieste premium con moltiplicatore per modello | Pro 300/mese, Pro+ 1.500/mese (fatturazione legacy); code review moltiplicatore 13 | 1° del mese 00:00 UTC | i modelli inclusi restano usabili (possibile rallentamento/rate limit); extra a 0,04 USD/richiesta con budget | https://docs.github.com/en/copilot/concepts/billing/copilot-requests |
| Ollama Cloud | pagina dei piani e delle quote **NON VERIFICATO** (la documentazione rimanda a ollama.com/pricing e alle impostazioni) | richieste, token, costo (per i report) | **NON VERIFICATO** | **NON VERIFICATO** | **NON VERIFICATO** | https://docs.ollama.com/cloud/usage.md |
| DeepSeek | concorrenza fissa per account, condivisa tra tutte le chiavi | richieste concorrenti | `deepseek-flash` 2.500, `deepseek-v4-pro` 500 | la richiesta conta dall'invio alla fine della risposta | 429 oltre la concorrenza; connessione chiusa dopo 10 minuti senza inizio inferenza; keep-alive in streaming | https://api-docs.deepseek.com/quick_start/rate_limit |
| Google Gemini API | per progetto (non per chiave) | RPM, TPM, RPD (+ IPM, TPD, strumenti); tetto di spesa su 10 minuti scorrevoli per alcuni tier (10 USD Tier 1, 200 USD Tier 2/3) | per tier Free/1/2/3, valori solo in AI Studio | RPD: mezzanotte fuso Pacific | 429 `RESOURCE_EXHAUSTED` | https://aistudio.google.com/docs/rate-limits |
| Mistral | tier per workspace; pagina limiti **NON VERIFICATO** (URL ufficiali testati rispondono 404) | RPS, token/min, token/mese | **NON VERIFICATO** | **NON VERIFICATO** | 429 (atteso, **NON VERIFICATO**) | — |
| Z.ai GLM Coding Plan | doppia finestra: 5 ore (rifornimento 5 ore dopo il consumo) + 7 giorni dalla sottoscrizione | "crediti" = (input·6,9 + cached·1,7 + output·24)/10.000 per GLM-5.3 | Lite 2.000 / 10.000; Pro 12.000 / 60.000; Max 28.000 / 140.000 (5 h / settimana); sconto 50% fuori picco (lun–ven 14–18 Singapore) | come a sinistra | **NON VERIFICATO** | https://docs.z.ai/devpack/overview |
| OpenRouter (gateway) | crediti per chiave con `limit_reset`; limiti per modello `:free` | crediti, richieste | free: 20 RPM; 50/giorno (<10 crediti) o 1.000/giorno | UTC | 429 con `X-RateLimit-*` e `Retry-After`; in streaming errore come chunk SSE `finish_reason: "error"` | https://openrouter.ai/docs/api-reference/limits |
| Altri piani di codifica a quota (Kimi, MiniMax, Qwen, ecc.) e provider del catalogo non elencati (Azure OpenAI, Bedrock, Vertex, compatibili custom) | **NON VERIFICATO**: nessuna fonte consultata. Azure/Bedrock/Vertex usano quote per regione/deployment in console cloud | — | — | — | — | — |

## 3. Dati reali sul consumo

| Provider | Dato esposto | Autorizzazione | Affidabilità | Prova |
|---|---|---|---|---|
| Anthropic API | intestazioni `anthropic-ratelimit-{requests,tokens,input-tokens,output-tokens}-{limit,remaining,reset}` su ogni risposta; `anthropic-workspace-id`; Rate Limits API (lettura limiti org/workspace); pagina Usage in console | chiave API (Rate Limits API: chiave amministrativa, **NON VERIFICATO** il tipo esatto) | Alta per il bucket al minuto; `remaining` arrotondato al migliaio. Non descrive la quota dei piani Claude | **Prova reale** 2026-11-12: richiesta minima con una chiave esistente, 200 OK, intestazioni complete (es. requests-limit 10000, input-tokens-limit 10000000). File: `/opt/routerly/evidence/ROUT-684/anthropic-headers.txt` |
| Piani Claude (OAuth/web) | pagina Settings > Usage ("Current session"); endpoint interno di utilizzo **NON VERIFICATO** (non documentato; non provato per termini d'uso e assenza di fonte ufficiale) | sessione utente | Sconosciuta | nessuna |
| OpenAI API | intestazioni `x-ratelimit-{limit,remaining,reset}-{requests,tokens}` | chiave API | Alta per RPM/TPM; reset in formato durata (`6ms`, `0s`) | **Prova reale** 2026-11-12: chat completions minima, limit-requests 10000, limit-tokens 10000000; `GET /v1/models` **non** restituisce intestazioni di limite. File: `openai-chat-headers.txt`, `openai-models-headers.txt` |
| GitHub Copilot | pagina utilizzo premium su GitHub; API **NON VERIFICATO** | account | **NON VERIFICATO** | nessuna |
| Ollama Cloud | `/api/usage` (richieste, token, costo; range 24 h / 7 g / 30 g, dati in ritardo) e `/api/balance` (crediti inclusi/acquistati) | chiave API | Media: dati con ritardo, nessun dato di finestra di sessione documentato | solo documentazione (nessuna chiave Ollama disponibile) |
| DeepSeek | nessuna intestazione documentata nella pagina letta; endpoint di saldo **NON VERIFICATO** | chiave API | — | nessuna (nessuna chiave) |
| Google, Mistral | Google: console quote; intestazioni **NON VERIFICATO**. Mistral **NON VERIFICATO** | — | — | nessuna (nessuna chiave) |
| Z.ai | pagina Charge Type (billing); API **NON VERIFICATO** | account | — | nessuna |
| OpenRouter | `GET /api/v1/key`: `limit`, `limit_remaining`, `limit_reset`, `usage_daily/weekly/monthly`, `free_model_daily_requests` | chiave API | Alta (valori del gateway, non del provider a monte) | solo documentazione |

**Stima dai soli registri Routerly.** Routerly conosce solo il traffico che passa dal gateway. Errore atteso: (a) traffico dello stesso account fuori dal gateway (app Claude, altri client) non visibile, quindi sottostima illimitata sui piani condivisi; (b) conteggio token diverso da quello del provider (es. ITPM Anthropic esclude i token letti dalla cache; token stimati se il provider non li riporta); (c) inizio sessione non noto se la prima richiesta è avvenuta fuori dal gateway; (d) più istanze Routerly o più chiavi sullo stesso account sommano male. Per limiti a finestra continua (token bucket) i registri locali approssimano bene solo se il gateway è l'unico client; per le quote di piano (5 h/settimana) vanno trattati come **limite inferiore**, da correggere con il primo 429.

Termini d'uso: la lettura delle intestazioni di risposta delle proprie chiamate API è uso normale. La lettura di endpoint non documentati con token di sessione/OAuth degli abbonamenti è **NON VERIFICATA** come consentita: da escludere dall'ambito iniziale finché non c'è conferma scritta dal provider.

## 4. Modello dati proposto

- **Limite provider (nuovo concetto, distinto da `Limit` di budget):** `ProviderLimit { id, scope, metric, window, value, source }`.
  - `window`: `{ kind: 'rolling', amount, unit }` | `{ kind: 'calendar', period, tz }` | `{ kind: 'session', durationHours, anchor: 'first_request' }` | `{ kind: 'fixed_cycle', days, anchorDate }` | `{ kind: 'token_bucket' }` (solo alimentato dalle intestazioni).
  - `metric`: estendere a più unità per lo stesso modello (richieste, token in/out, crediti, richieste premium con moltiplicatore, concorrenza).
  - `scope`: connessione (chiave), gruppo di modelli (limite condiviso: es. famiglie Anthropic Opus 4.x, Fable 5/5.1, o crediti Z.ai condivisi tra modelli), account/piano.
- **Semantica finestre:** inizio alla prima richiesta (sessione Claude 5 h, budget per modello LiteLLM); calendario con fuso esplicito (UTC per Copilot/OpenRouter/Anthropic spesa; Pacific per Gemini RPD; Singapore per fascia di picco Z.ai); il cambio d'ora non deve spostare i confini: calcolare i confini in UTC o con libreria di fusi (oggi `setHours` locale rompe a DST e dipende dal fuso del server).
- **Più chiavi per lo stesso provider:** il contatore è per connessione se il limite è per chiave, per account se condiviso (DeepSeek: tutte le chiavi dell'account; OpenAI: per progetto; Gemini: per progetto). Serve un identificativo di "account/progetto" dichiarato dall'operatore, altrimenti le chiavi si contano separatamente (ipotesi ottimistica, documentata).
- **Stato:** contatori derivati dai `UsageRecord` + ultimo snapshot osservato dalle intestazioni (`remaining`, `reset`, istante di osservazione). Lo snapshot reale vince sulla stima quando è recente.

## 5. Modelli custom e predefiniti

L'operatore oggi dichiara `limits[]` a mano per modello. Onere alto e soggetto a errori. Proposta: **preset per piano** nel catalogo (es. "Claude Max 5x", "Z.ai Lite", "Copilot Pro", "Anthropic API Tier Build") che precompilano i `ProviderLimit`; l'operatore sceglie il preset e può sovrascrivere i valori. Per i provider a intestazioni (Anthropic/OpenAI API) la configurazione può essere nulla: i limiti si apprendono dalle risposte. Per modelli custom, formulario minimo: unità, valore, tipo finestra, ancoraggio.

## 6. Integrazione nel routing

- **Filtro di esclusione (hard):** esclude un candidato solo quando il limite è certo (snapshot reale con `remaining = 0` e `reset` futuro, oppure 429 recente con `retry-after`/`reset`). Evita il rischio di escludere sulla base di stime sbagliate.
- **Policy a punteggio (soft):** nuova policy (o estensione di `budget-remaining`) che penalizza vicino al limite con la stessa curva di headroom; solo punteggi, mai esclusione. Si combina con le policy esistenti senza duplicarle: `rate-limit` resta sulla frequenza di invio, `budget-remaining` sul budget configurato dall'operatore, `health` sugli errori.
- **Interazione:** un 429 per quota provider non deve far crescere l'error rate di `health` (altrimenti il circuit breaker si apre per una causa diversa): va classificato come "limite" con `reset` noto.
- **Streaming e richieste in volo:** il consumo di token si conosce solo a fine stream; per i limiti a token il controllo è prima della richiesta (stima), la riconciliazione dopo. Le richieste in volo non vanno interrotte al superamento; a livello di concorrenza (DeepSeek) conta il numero di richieste attive, che Routerly già traccia in `usage/pending.ts`. Errori in streaming (OpenRouter) arrivano come chunk SSE, non come status HTTP: il classificatore deve gestirli.
- **Più istanze:** i contatori locali non si sommano; vedi rischi.

## 7. Esperienza d'uso

- Dashboard: barra di avanzamento per limite con tempo al reset e origine del dato (reale/stimato); stato del modello "vicino al limite" nella decision trace.
- CLI: `routerly limits` per elencare finestre, consumo, reset, origine; preset per piano in creazione modello.
- Notifiche: soglie (es. 80% e 95%) riusando il modulo `notifications` (esiste già la causa `budget.threshold_reached`); report periodico di utilizzo per connessione/piano.

## 8. Stato dell'arte

| Strumento | Approccio | Pro | Contro |
|---|---|---|---|
| LiteLLM proxy | Budget per chiave/team/utente/modello con `budget_duration`; per-model la finestra parte dalla prima richiesta riuscita; contatori TPM/RPM in Redis per più istanze; prenotazione di costo prima della chiamata | Multi-istanza, riconciliazione | Richiede DB/Redis; senza Redis i limiti si moltiplicano per istanza; budget per modello è Enterprise; non legge quote reali del provider (https://docs.litellm.ai/docs/proxy/users) |
| OpenRouter | Limiti di credito per chiave, endpoint `GET /key` con `limit_remaining` e `limit_reset`, errori in streaming come SSE | Dati di consumo espliciti per chiave | Rappresenta i limiti del gateway, non del provider a monte (https://openrouter.ai/docs/api-reference/limits) |
| ccusage | Legge i log locali degli agenti, blocchi di fatturazione a 5 ore, report giornalieri/mensili | Nessuna credenziale, funziona offline | Stima solo dal log locale, costi da listino LiteLLM (https://github.com/ryoppippi/ccusage) |
| Portkey e altri gateway | **NON VERIFICATO** (non consultati) | — | — |

## 9. Rischi

1. **Stima sbagliata:** i registri vedono solo il traffico del gateway. Mitigazione: etichetta "stimato", snapshot reale quando disponibile, esclusione dura solo con dato certo.
2. **Deriva dei contatori:** conteggio token del provider ≠ conteggio locale (cache, arrotondamento a 1.000 token in Anthropic). Mitigazione: riallineamento dallo snapshot delle intestazioni a ogni risposta.
3. **Concorrenza tra istanze:** contatori locali; più istanze moltiplicano il limite effettivo (stesso problema documentato da LiteLLM senza Redis). Mitigazione iniziale: dichiarare il supporto a una sola istanza; sincronizzazione condivisa più avanti.
4. **Privacy:** i contatori contengono solo numeri e timestamp, mai contenuti di richieste; le credenziali di lettura restano cifrate e fuori da log, audit e risposte.
5. **Termini d'uso:** endpoint non documentati con token di abbonamento: non usare (vedi §3).
6. **Fuso e DST:** il codice attuale dipende dal fuso del processo; i reset dei provider sono in UTC, Pacific o fuso locale dell'account.
7. **Contenuti in evoluzione:** i valori dei piani cambiano (Anthropic dichiara che può modificare i limiti); i preset devono avere data e fonte.

## 10. Alternative di progetto

- **A. Solo stima locale** (estendere `Limit` con finestre di sessione e gruppi condivisi, nessuna lettura dal provider). Pro: nessuna credenziale in più, nessun problema di termini d'uso, piccola. Contro: errata per piani condivisi con altri client; nessuna correzione.
- **B. Solo dati reali dal provider** (intestazioni/endpoint). Pro: preciso dove esiste. Contro: copre solo Anthropic/OpenAI API, OpenRouter, Ollama; nulla per piani a quota; dipende dal provider.
- **C. Ibrida (raccomandata):** modello `ProviderLimit` con stima locale come base e snapshot dalle intestazioni di risposta come correzione; il 429 classificato come segnale di limite con `reset`; preset per piano; esclusione dura solo con dato certo, penalità a punteggio altrimenti.

**Raccomandazione: C**, per fasi. Motiva: gli unici dati reali ottenibili senza rischio sono le intestazioni di risposta (provate su Anthropic e OpenAI); per i piani a quota non esiste alcun dato ufficiale leggibile, quindi la stima locale è inevitabile, ma va esposta come stima e corretta dal primo 429.

## 11. Ambito iniziale e sotto-item proposti

Ambito iniziale: limiti per connessione/gruppo di modelli con finestre `rolling`, `calendar` (con fuso) e `session`; lettura delle intestazioni di risposta di Anthropic API e OpenAI; classificazione 429 come "limite" con reset; policy a punteggio; preset per 3-4 piani; dashboard e CLI di sola lettura. Fuori ambito: endpoint non documentati dei piani, sincronizzazione multi-istanza, Mistral/Google/Ollama finché non verificati.

Sotto-item proposti (da creare in Backlog «Da decidere»; la CLI `rtr2` non offre la creazione di item, vanno inseriti da chi gestisce Plane):

1. Modello dati `ProviderLimit` (finestre sessione/calendario con fuso/ciclo fisso, unità multiple, gruppi condivisi) e correzione del calcolo dei confini a DST/fuso.
2. Acquisizione snapshot dalle intestazioni di risposta (Anthropic, OpenAI) con persistenza e riallineamento dei contatori.
3. Classificazione 429/errori SSE come segnale di limite (con `reset`) separato dall'error rate di `health`.
4. Filtro di esclusione con dato certo + policy a punteggio "vicino al limite" (richiede coordinamento con `budget-remaining`/`rate-limit`).
5. Preset di limiti per piano e per modelli custom (con data e fonte), selezione da dashboard e CLI.
6. Dashboard e CLI: stato dei limiti, tempo al reset, origine stimato/reale; notifiche di soglia e report di utilizzo.
7. Verifica provider mancanti (Mistral, Google intestazioni, Ollama Cloud piani, DeepSeek saldo, Copilot API, altri piani di codifica) con prove reali e parere sui termini d'uso.
8. Sincronizzazione contatori tra più istanze (rimandato).

## 12. Evidenze e sicurezza

- Prove: `/opt/routerly/evidence/ROUT-684/{anthropic-headers,openai-chat-headers,openai-models-headers}.txt`. Contengono solo intestazioni di limite e id richiesta; nessuna credenziale (verificato con ricerca di segreti).
- Le chiavi sono state lette da `rtr secrets` e usate solo in memoria da riga di comando, mai scritte su file o log.
- Nessuna modifica al codice: l'unico file committato è questo documento.

## 13. Scelte adottate in ROUT-683 (implementazione)

Scelte prese nello sviluppo di ROUT-683 sulla base di questa analisi (raccomandazione C, ibrida). Restano soggette a conferma di Carlo (AC1 di ROUT-683): una correzione arriva come ritorno sull'item.

1. **Modello dati:** nessun nuovo tipo `ProviderLimit`; `Limit` esteso in modo additivo (nessuna migrazione). Finestre `session` (`sessionHours`, inizio alla prima richiesta dopo la fine della sessione precedente) e `days` (`periodDays` + `anchorDate`, aritmetica UTC, immune al cambio d'ora). Unità `provider_units` = chiamate x `unitsPerCall` (moltiplicatore delle richieste premium Copilot). `scope: "global"` conta il limite su tutti i router (quota del provider condivisa); senza `scope` il comportamento resta quello di prima (per router). Gruppi di modelli condivisi e contatori per connessione: rimandati.
2. **Fonti dei dati reali:** solo intestazioni di risposta delle chiamate che passano dal gateway (§3: uso normale, provato su Anthropic API e OpenAI): `anthropic-ratelimit-<k>-limit|remaining|reset`, `x-ratelimit-limit|remaining|reset-<k>`; `anthropic-ratelimit-unified-<w>-utilization|reset` letto solo se il provider lo invia (NON VERIFICATO su fonte ufficiale). Il limite indica la finestra con `providerWindow`; il dato del provider vince sulla stima finché il suo reset è nel futuro. Conservato in memoria (dopo un riavvio vale la stima fino alla risposta successiva). Nessun endpoint non documentato, nessuna credenziale in più.
3. **Routing:** un modello con limite esaurito (stima o dato provider) è escluso dal pre-filtro esistente fino a `resetsAt` e riammesso al reset. Penalità vicino al limite: configurazione opzionale `nearLimit`/`penalty` della policy `budget-remaining` (solo punteggi, nessuna logica nel selettore), invece di una nuova policy: evita due policy che misurano la stessa cosa (§6).
4. **Ambito iniziale dei provider:** dati reali Anthropic API e OpenAI-compatibili; abbonamenti Claude, Copilot, Ollama Cloud, Z.ai con limiti dichiarati dall'operatore o dal catalogo (stima). Catalogo provider: campo `limits` per modello con `source` obbligatoria; nessun valore inserito nel catalogo incluso finché non verificato (§2 marca i valori dei piani come non pubblicati).
5. **Avvisi:** eventi `budget.quota_threshold_reached` (80%), `budget.quota_exhausted`, `budget.quota_reset`, una volta per finestra, con soli numeri e timestamp.
