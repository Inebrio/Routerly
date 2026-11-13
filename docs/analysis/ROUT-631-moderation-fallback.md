# ROUT-631 — Analisi: rifiuti per moderazione e passaggio automatico ad altro modello

Stato: analisi (nessuna modifica al codice). Percorsi relativi a `packages/service/src/modules/` salvo diversa indicazione. Riferimenti verificati sul branch dopo il merge di `release/0.6.1` (che include ROUT-682, strategia di fallback attiva).
Metodo: lettura del codice e della documentazione del repo; nessun contenuto reale inviato ai provider. I comportamenti dei provider marcati **[da verificare]** derivano dalla documentazione pubblica nota e NON sono stati provati con chiamate reali: la verifica va fatta nel primo sotto-item (S1) con risposte registrate o mock.

## 1. Come rispondono i provider a un rifiuto di moderazione

Routerly parla con quasi tutti i provider tramite il formato OpenAI (`provider/openai.ts`, `azure-openai.ts`, `gemini.ts` → endpoint `/v1beta/openai/`, `vertex.ts` → `/endpoints/openapi`, `ollama.ts`, `custom.ts`) e con adapter nativi per Anthropic (`anthropic.ts`, `anthropic-oauth.ts`, `anthropic-web.ts`) e Bedrock (`bedrock.ts`, Converse). `provider/messages-compat.ts` e `provider/responses-compat.ts` (non in `reverse-proxy/`) traducono in uscita verso i client Anthropic Messages e OpenAI Responses.

| Provider | Rifiuto sul prompt | Rifiuto sulla risposta | Streaming | Affidabilità come errore |
|---|---|---|---|---|
| openai / custom OpenAI-compat | HTTP 400, `error.code` `content_policy_violation` / `content_filter` (anche `invalid_prompt`) **[da verificare]** | HTTP 200, `finish_reason: "content_filter"`; `message.refusal` valorizzato (structured outputs) | chunk finale con `finish_reason: content_filter`; `delta.refusal` | 400 con codice: alta. `finish_reason`: alta ma arriva come 200. `refusal` testuale: ambigua (modello che rifiuta "a parole") |
| azure-openai | HTTP 400 `code: content_filter` + `innererror.content_filter_result` (categorie hate/sexual/violence/self_harm, jailbreak) **[da verificare]** | 200 con `finish_reason: content_filter` e `content_filter_results` | filtro asincrono: può troncare a stream iniziato con `finish_reason: content_filter` | Alta, il filtro Azure è deterministico per policy configurata |
| anthropic | HTTP 400 `invalid_request_error` per policy (raro) | HTTP 200, `stop_reason: "refusal"` (+ `stop_details`) | `message_delta.delta.stop_reason = "refusal"`, anche dopo testo parziale | `stop_reason: refusal`: alta. Un 400 generico NON è distinguibile da errore di richiesta |
| anthropic-oauth / -web | come anthropic; il web può restituire testo di rifiuto senza segnale strutturato | idem | idem | Solo `stop_reason` è affidabile |
| bedrock (Converse) | `ValidationException`/`AccessDeniedException` con messaggio guardrail **[da verificare]** | 200, `stopReason: "guardrail_intervened"` o `"content_filtered"` | evento `messageStop` con quel `stopReason` | Alta sullo `stopReason`; i messaggi di errore sono testo libero (non affidabili) |
| gemini (compat OpenAI) | HTTP 400 `INVALID_ARGUMENT`; `promptFeedback.blockReason` sull'API nativa, nella compat spesso 200 vuoto **[da verificare]** | `finish_reason: "content_filter"` (nativo: `SAFETY`, `PROHIBITED_CONTENT`, `RECITATION`) | ultimo chunk con `finish_reason` | Media: la compat mappa `SAFETY`→`content_filter`; 200 con `choices` vuoto è ambiguo |
| vertex (compat OpenAI) | come gemini; errore 400 con `blockReason` nel messaggio | `content_filter` | idem | Media, come gemini |
| ollama | nessuna moderazione lato server | nessuna; il modello può rifiutare a parole | — | Nessun segnale strutturale: non rilevabile |
| deepseek/groq/mistral/xai ecc. (custom) | HTTP 400 con messaggi eterogenei | `finish_reason` spesso solo `stop` | — | Bassa: solo se il provider emette `content_filter` |

### Cosa fa oggi Routerly con questi segnali (fatti dal codice)
- **Classificatore** `resilience/classifier.ts::classifyUpstreamError`: restituisce `content-safety` in due casi: (a) `body.stop_reason === 'refusal'` (corpo sintetico), (b) HTTP 400 con `error.code`/`error.type` che matcha `/content_polic|content_filter/i`. Qualsiasi altro 400 → `invalid-request`.
- **Nessuno costruisce il corpo sintetico (a)**: il commento dice che l'executor "può" passarlo, ma `reverse-proxy/execute.ts` chiama il classificatore solo nei `catch` (L497, L619, L712). Un 200 con rifiuto non è mai un errore, quindi (a) è codice morto in pratica.
- **Adapter che perdono il segnale**: `anthropic.ts::finishReason` (L207-209) mappa tutto ciò che non è `max_tokens`/tool (quindi anche `refusal`) → `'stop'`; `bedrock.ts` (L162, L240) mappa tutto ciò che non è `end_turn` a `'length'` (anche `guardrail_intervened`). Il client riceve un completamento normale/troncato, e Routerly non sa che era un rifiuto.
- **Percorso opposto (uscita)**: `messages-compat.ts::finishReasonToStopReason` (L196) mappa `content_filter` → `refusal`; `responses-compat.ts::statusFor` (L251) mappa `content_filter` → `incomplete`. `reverse-proxy/helpers.ts::buildContentFilterBlock` (L34) produce il blocco wire-faithful quando è Routerly (guardrail) a bloccare.
- **Effetto di un 400 `content_filter` oggi**: `recordFault` (`resilience/record.ts`) → livello `model` → `resilience/store.ts` L87 (chiamata a `recordLockout`, definito L132): il modello viene escluso per 5 minuti (commento "ponytail: 5 minute lockout, a guess") per TUTTE le richieste, anche se il rifiuto dipendeva dal singolo prompt. Questo è un difetto di progetto da correggere (vedi §2).

**Segnali affidabili come errore**, in ordine: (1) HTTP 400 con codice `content_filter`/`content_policy_violation` (Azure/OpenAI); (2) `stop_reason: refusal` Anthropic; (3) `finish_reason: content_filter` (OpenAI/Azure/Gemini/Vertex); (4) `stopReason: guardrail_intervened|content_filtered` Bedrock. **Non affidabili**: testo di rifiuto libero, 200 con contenuto vuoto senza `finish_reason`, qualsiasi 400 senza codice, messaggi d'errore testuali.

## 2. Fallback e routing oggi, e collocazione della funzione

Fatti dal codice:
- `routing/router.ts::scoreCandidates`/`routeRequest` produce una lista ordinata di `candidates` (resilienza `filterAvailable`, limiti, policy, ranking). Il profilo ha `fallbackStrategy` (`routing/profiles/presets.ts`, `api/profiles.ts` L56; `routing/router.ts` L33 la porta nel risultato di routing) con valori `next-best`, `retry-after-cooldown`, `abort`.
- **Il fallback reale è `reverse-proxy/candidate-loop.ts::runCandidateLoop` + strategia del profilo** (ROUT-682, presente in `release/0.6.1`). `attempt` ritorna `AttemptOutcome` (`true` | `'skip'` | `{reason, retryable}`, L37); a fallimento il ciclo applica la strategia: `abort` (L93) ferma tutto, `retry-after-cooldown` (L98) ritenta lo stesso modello fino a `MAX_COOLDOWN_RETRIES = 2` (L29) con attesa `COOLDOWN_MS` solo se `retryable`, altrimenti passa al candidato successivo (`next-best`, default). `takeAttemptFailure` (L118) ricava `{reason, retryable}` dall'errore stashato in `ctx.attemptError` (solo status o nome errore, mai il messaggio); `laneFallbackOptions` (L128) passa strategia, gate di salute `canRetry` e traccia `router:fallback`. Usato dalle lane `lanes/openai.ts::openaiAttempt` (L246, L284) e `lanes/anthropic.ts` (L268, L290). `routing/orchestrate.ts::forwardToRouter` (L245) usa lo stesso ciclo ma **senza** strategia/opzioni (candidati = router, default `next-best`).
- **`routing/fallback/index.ts::FALLBACK_MAP` (`nextBestStrategy`, `retryAfterCooldownStrategy`, `abortStrategy`, con `FallbackContext{failed, remaining, error, isAvailable}`) non è usato da nessun codice di produzione**: `grep -rn FALLBACK_MAP packages` trova solo la definizione. La logica attiva è duplicata inline in `runCandidateLoop`. Conseguenza per questa funzione: il punto di estensione è `runCandidateLoop`/`takeAttemptFailure` (e l'`AttemptOutcome`), non `FALLBACK_MAP`; se si vuole usare `FallbackContext.error` va prima collegato o rimosso il duplicato (da decidere in S2, senza renderlo prerequisito).
- Eventi: `routing.fallback_used` è emesso solo dalla lane OpenAI (`lanes/openai.ts` L259); `routing.no_candidates` a esaurimento (L275); la traccia `router:fallback` (decisione strategia) è emessa da `laneFallbackOptions`. Per 4xx deterministici l'ultimo errore è restituito al client (`UPSTREAM_PASSTHROUGH_STATUS`, `last-upstream-error.ts`; `retryable: false` in `takeAttemptFailure`).
- Il fault è registrato una volta sola in `execute.ts::handleProviderResult` (`llmChat` L497, `llmStream` L619/L712).
- `routing/passthrough-exceptions.ts`/`validate-passthrough.ts`: modalità passthrough con eccezioni per modello; il fallback passthrough in `routing/index.ts` scatta su `all_models_excluded_by_policies`.

### Opzioni di collocazione
**A. Estensione del fallback esistente (consigliata).** Il rifiuto è un esito di un tentativo, esattamente come 5xx/429: stessa lista `candidates`, stesso ciclo, stessi eventi/trace. Si aggiunge: (1) rilevamento del rifiuto *dentro* `llmChat`/`llmStream` (non nei `catch`) che lo converte in un errore tipizzato `ModerationRefusalError` con `fault: content-safety`, (2) nel `runCandidateLoop`/`attempt` la scelta del sostituto filtra `remaining` con una funzione `pickReplacement` (§4). Pro: nessuna nuova fase, riuso di budget/PII/guardrail per candidato (`upstream.prepare` gira per ogni candidato), un solo punto per limiti e costi. Contro: obbliga a rendere il rifiuto un errore anche per 200 (modifica degli adapter), e a separare lockout per-prompt da lockout per-modello.
**B. Fase dopo il routing (nuovo processor).** Una fase `routing.moderation` che ripete il routing escludendo il modello. Pro: isolamento. Contro: duplica ranking/limiti/budget, bypassa il ciclo candidati (doppio conteggio tentativi), complica orchestrator e passthrough; viola "non forzare l'architettura".

**Raccomandazione (collocazione): A.** Nuova azione nella classe errore `content-safety` già esistente; NON una fase separata. Va però risolto prima il lockout di 5 minuti: un rifiuto di moderazione deve penalizzare il modello solo per quella richiesta (o con soglia: N rifiuti/finestra) e non togliere il modello a tutti. Il rifiuto si innesta come nuovo `reason`/`retryable` di `AttemptOutcome` in `runCandidateLoop`, senza nuova strategia: con `abort` il rifiuto non causa fallback, con `retry-after-cooldown` va escluso il retry sullo stesso modello (il prompt verrebbe rifiutato di nuovo: `retryable: false` per `content-safety`).

## 3. Streaming

Fatti: `execute.ts::llmStream` (L591-615) attende il primo chunk (`iter.next()` con race su TTFT) PRIMA di restituire il generatore; un errore prima del primo chunk viene rilanciato e il ciclo candidati passa al successivo senza che nulla sia stato scritto al client (commento in `openaiAttempt`: "candidates fail before the first chunk"). Dopo il primo chunk (`reply.hijack()` e `reply.raw.write` in `lanes/openai.ts` L328-392) un errore è mid-stream (`execute.ts` L704-715) e non ha fallback.

Regole proposte:
1. **Passaggio consentito solo prima del primo dato inviato al client.** Rifiuto prima del primo chunk (HTTP 400, o primo chunk con `finish_reason: content_filter` e nessun contenuto): ritenta con il sostituto; il client non vede nulla.
2. **Primo chunk "vuoto"**: i chunk con solo `role` o delta vuoto non sono dati visibili. Estendere il buffer del primo chunk a "primo chunk con contenuto, tool call o finish_reason", così un `content_filter` immediato è ancora recuperabile. Limite: 1 chunk di anticipo (latenza trascurabile), niente buffer lunghi.
3. **Rifiuto a stream iniziato** (Azure async filter, Anthropic `refusal` dopo testo): NON cambiare modello (il client ha già testo parziale; cambiare darebbe una risposta incoerente o duplicata). Chiudere come oggi: il segnale originale passa al client (`finish_reason: content_filter` / `stop_reason: refusal`) e viene registrato come `moderation_refused_midstream` nel trace/audit. Eccezione opzionale, fuori scope: modalità "buffer completo" per router con guardrail di risposta (già esiste `wrapWithResponseGuardrail`, `helpers.ts` L262, che bufferizza) dove il passaggio è ancora possibile.
4. **Nessun segno visibile al client**: niente header o campi nuovi nel corpo; il modello effettivo resta quello dichiarato dal campo `model` già gestito per i fallback; l'informazione va solo in trace, evento `routing.fallback_used` (esteso con `reason: moderation`) e audit.

## 4. Scelta del sostituto

Input disponibili: `remaining: ScoredCandidate[]` (già filtrati da resilienza, limiti, policy), `ModelConfig.capabilities` (thinking, tools, vision…), prezzi nel catalogo, `routingMemoryStore.ts` (memoria di routing esistente), eventi/trace.

- **S-A. Regole deterministiche (consigliata come base).** Dal `remaining` si scartano i modelli con capacità incompatibili con la richiesta (tool, vision, contesto, JSON mode), si scarta lo stesso provider/famiglia del rifiuto (stesso provider = stessa policy, rifiuto probabile), poi si prende il primo per ranking. Pro: prevedibile, nessun costo extra, testabile. Contro: non apprende.
- **S-B. Regole + storico rifiuti per tipo di richiesta.** Si aggiunge un contatore per (modello, classe di richiesta: es. `intent`/categoria da `routing/intent`) in una finestra mobile, nello stile di `routingMemoryStore.ts`; i modelli con tasso di rifiuto alto per quella classe vanno in coda. Pro: evita di ritentare su modelli che rifiutano sempre quella classe. Contro: serve storage/retention e definizione della classe (senza contenuti: solo categoria, mai testo del prompt); rischio di dati sparsi.
- **S-C. Modello decisore (facoltativo).** Un modello (come `llm` policy, `routingModelId` + `fallbackModelIds`) sceglie tra i candidati compatibili. Pro: flessibile. Contro: costo e latenza extra, invia il prompt (già rifiutato) a un ulteriore modello: rischio privacy/policy; va dietro PII scrubbing e sempre con il tetto di tentativi. Fuori dal percorso predefinito.

**Raccomandazione (sostituto): S-A come default, S-B come evoluzione dopo misura, S-C solo opt-in per router.** Il filtro S-A è un'unica funzione pura `pickReplacement(ctx)` riusata da tutte le lane.

## 5. Trasversali

- **Limite tentativi**: tetto `maxModerationFallbacks` (default 1, max 2) separato dal conteggio dei candidati: un rifiuto di moderazione di solito è ripetuto dai modelli vicini. Superato il tetto, si restituisce il rifiuto originale al client (non un 503), preservando `finish_reason`/`stop_reason`.
- **Anti-ciclo**: insieme `triedModelIds` per richiesta (il ciclo già avanza solo in avanti, quindi non c'è ciclo semplice); nell'orchestrator un candidato-Router non va rivisitato (`forwardToRouter`): il tetto vale sull'intera richiesta, non per router annidato.
- **Costi**: il tentativo rifiutato può aver consumato token in ingresso (e in uscita se filtro sulla risposta). Va registrato come riga d'uso distinta con esito `moderation_refused` e attribuito al modello che ha rifiutato (`execute.ts` registra costi nel `finally`; oggi gli esiti sono solo `success|error|timeout`). Il report non deve contare il rifiuto come richiesta riuscita; il costo totale della richiesta = rifiuto + sostituto. Il budget per candidato (`upstream.prepare`) si applica anche al sostituto.
- **PII** (`pii/index.ts`): lo scrubbing avviene prima dei candidati, quindi il sostituto riceve lo stesso messaggio già scrubbato; nessun nuovo passaggio di dati. Se il sostituto è su un provider diverso, vale la stessa policy PII del router. Il dettaglio del rifiuto (testo del provider) non va loggato se può contenere il prompt: registrare solo categoria/codice.
- **Regole di sicurezza/guardrail** (`guardrails/guardrails.ts`): un blocco deciso da Routerly (guardrail request/response) NON deve mai attivare il fallback: è una decisione di policy dell'operatore, non un rifiuto del provider. Il fallback non deve poter aggirare una moderazione voluta: opzione per router `moderationFallback: off|on` (default **off** per router esistenti) e possibilità di vietare il passaggio verso provider non approvati (insieme dei candidati già limitato al router). Dal punto di vista della sicurezza va detto esplicitamente che questa funzione serve per rifiuti falsi positivi, non per eludere i filtri: va decisa da Carlo l'opt-in.
- **Resilienza**: separare "rifiuto per prompt" dal lockout di modello (§2).

## 6. Superfici da toccare

| Superficie | Cosa |
|---|---|
| Servizio | `resilience/classifier.ts` (segnali 200: `finish_reason`/`stop_reason`), adapter `anthropic.ts`, `bedrock.ts` (non perdere `refusal`/`guardrail_intervened`), `execute.ts` (rilevamento in `llmChat`/`llmStream`, esito `moderation_refused`, costi), `candidate-loop.ts` + `lanes/openai.ts`/`anthropic.ts`/`orchestrate.ts` (`pickReplacement`, tetto), `resilience/store.ts`/`record.ts` (lockout), `shared/src/types` (campo router `moderationFallback`) + `api/routers.ts` (validazione zod) |
| CLI | `packages/cli/src/commands/router.ts` (flag per abilitare/limite), `resilience.ts` (mostra categoria), `report.ts` (conteggio rifiuti/fallback) |
| Dashboard | form router in `packages/dashboard/src` (toggle e limite), pagina utilizzo/log con esito `moderation_refused`, trace/Playground |
| Documentazione | `docs/concepts/routing.md` (sezione Fallback Strategies, L338: strategie attive e modificabili da dashboard/CLI; aggiungere il comportamento sul rifiuto), `docs/concepts/security.md`, `docs/reference/provider-compatibility.md` (tabella segnali di rifiuto), pagine CLI/dashboard |
| Audit | `audit/` evento "fallback per moderazione" con modello di origine/destinazione e codice (senza contenuto) |
| Report usage | `usage/tracker.ts`, `usageStore.ts`, `timeline.ts`: nuovo esito, costo del tentativo rifiutato, filtro nel report CLI/dashboard |
| Traduzioni | `packages/dashboard/src/locales/*.json` (43 lingue) per le nuove stringhe; `docs-consistency.test.ts` e `i18n.test.ts` verificano la coerenza |

## 7. Raccomandazione

1. **Collocazione**: estendere il fallback esistente (opzione A), con `content-safety` come classe già presente; nessuna fase nuova.
2. **Rilevamento**: promuovere a errore tipizzato i quattro segnali affidabili (§1), anche quando il provider risponde 200; non interpretare mai il testo.
3. **Streaming**: cambio modello solo prima del primo dato visibile; a stream iniziato il rifiuto passa al client invariato.
4. **Sostituto**: regole deterministiche (S-A) come default; storico (S-B) dopo misura; modello decisore (S-C) solo opt-in.
5. **Sicurezza**: opt-in per router (default off), tetto 1 (max 2), nessun fallback per blocchi di guardrail Routerly, lockout non più globale per un rifiuto di prompt.
6. **Interazione con la strategia del profilo**: `fallbackStrategy` è già attiva (ROUT-682). Il rifiuto per moderazione è non-ritentabile sullo stesso modello e con `abort` non fa fallback; `FALLBACK_MAP` è inutilizzato (duplicato di `runCandidateLoop`): non è un prerequisito, va solo evitato di costruirci sopra.

Decisioni prese in analisi (Carlo può ribaltarle): default off; tetto 1; il rifiuto a stream iniziato non fa fallback; nessun header visibile al client.

## 8. Proposta di sotto-item di implementazione (da creare in Backlog con "Da decidere")

| # | Titolo | Criteri sintetici |
|---|---|---|
| S1 | Servizio: rilevamento affidabile dei rifiuti di moderazione | Adapter Anthropic/Bedrock non perdono `refusal`/`guardrail_intervened`; `llmChat`/`llmStream` convertono i 4 segnali in `content-safety`; test con risposte registrate per ogni provider; i segnali ambigui non scatenano nulla |
| S2 | Servizio: passaggio ad altro modello dopo rifiuto (opt-in per router) | Campo `moderationFallback` nel router + API; `pickReplacement` (S-A); tetto e anti-ciclo; solo prima del primo dato; blocchi guardrail esclusi; lockout non più globale per prompt; test lane OpenAI/Anthropic/orchestrator |
| S3 | Servizio: costi, esito e audit del rifiuto | Esito `moderation_refused` con costo attribuito al modello rifiutante; evento audit e `routing.fallback_used` con `reason`; nessun contenuto in log |
| S4 | CLI | Flag router per abilitare/limite; `report` mostra rifiuti e fallback; test comandi |
| S5 | Dashboard | Toggle e limite nel form router; esito nei log/utilizzo; trace nel Playground; test pagina |
| S6 | Traduzioni | Stringhe nuove in tutti i 43 locale; `i18n.test.ts` verde |
| S7 | Documentazione | routing, security, provider-compatibility (segnali), CLI/dashboard; `docs-consistency.test.ts` verde |
| S8 | (Opzionale, dopo misura) Storico rifiuti per classe di richiesta e modello decisore | S-B con finestra mobile e solo categoria; S-C opt-in con PII scrubbing; decisione di Carlo dopo S2 |

Ordine: S1 → S2 → S3 → (S4, S5, S6, S7 in parallelo) → S8.
