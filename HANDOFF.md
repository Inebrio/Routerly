# HANDOFF ROUT-439

## Ritorno 6 (conflitto di merge con release/0.6.1)
- Merge di `release/0.6.1` risolto: `locales/en.json` (tenuti `traceContent` e `decision`), `api/api.ts` (import `getTraceRouterId` + `stripStoredTraceContent`; `GET /api/traces/:id` ora con `inRouterScope` della release E `traceForViewer`), `trace/routes.ts` (SSE: `matches(query, event, routerIds)` della release + strip del testo senza `trace:read`).
- Integrazione con lo scope per router (ROUT-596): `DELETE /api/traces/content` ora rispetta `routerIds` dell'utente (403 `router_not_assigned` se `routerId` fuori scope; senza filtro cancella solo i record dei suoi router).
- Verifica: tsc service/dashboard/cli puliti; service `trace/ api.test usage audit` 19 file / 1118 verdi; cli `report service profiles` 212; dashboard `TraceLog RouterGeneralTab ProfileFormPage` 65. CHANGELOG/docs senza marker di conflitto.
- Criteri: invariati rispetto al ritorno 5 (AC1-AC8, PASS in test sulla box t4/t6); da riprovare solo la regressione stream/non-stream e lo scope sul build nuovo.

## Ritorno 5 (AC2: risposte in streaming)
- `trace/snapshots.ts`: per `result.kind === 'stream'` gli snapshot di risposta avvolgono l'iteratore con un tap pass-through (`tap()`), che accumula `choices[0].delta.content` e alla fine (o al taglio, `finally`) emette `content:from-provider` / `content:postprocessed` / `content:returned` con `content: { responseText }`, `details.streamed: true`. Nessun buffering: i chunk al client sono identici (AC6). Il tap from-provider e' il piu' interno (weight -1000, prima di pii.output/guardrail), postprocessed l'ultimo di response.postprocess, returned subito prima della scrittura della lane. Capture off: nessun wrap.
- Funziona per lane OpenAI, Responses e Anthropic (i chunk interni sono sempre in formato OpenAI).
- Test: `trace/content.test.ts` (2 nuovi: stream con PII simulato from-provider=dave@, postprocessed/returned=[EMAIL], chunk invariati; capture off: body non wrappato, nessun testo). `npm test -w @routerly/service -- trace/ pii guardrails reverse-proxy/execute`: 13 file / 435 verdi; tsc service pulito.
- Dashboard/CLI: nessun codice nuovo; TraceEntryRenderer mostra `responseText`, TraceLog diffa le righe JSON tra snapshot consecutivi, `report trace-content` elenca ogni `content:*`. Docs `docs/api/management.md` e CHANGELOG aggiornati.
- Criteri: AC2 stream provato da test unitario (da riprovare sulla box: router t439-pii stream:true, GET /api/usage/:id deve mostrare le 3 fasi). Gli altri AC invariati.
- Flake noto usageNdjson 'read cost' sotto load: non toccato.

## Ritorno 4 (AC2: risposta come ricevuta dal provider, non-stream)
- Nuovo snapshot `content:from-provider` (`trace/snapshots.ts`, fase response.postprocess, weight -1000: prima di pii.output e guardrail.response). Ordine: from-provider -> [pii/guardrail] -> postprocessed -> returned; il diff in TraceLog / `report trace-content` mostra cosa cambia ogni passo.
- Test: `trace/content.test.ts` (email presente in from-provider, assente in postprocessed; ordine), `ordering.test.ts`. Docs `docs/api/management.md`, CHANGELOG.
- Dashboard/CLI: nessun codice nuovo (rendono/elencano ogni `content:*` genericamente).
- Verifica: `npm test -w @routerly/service -- trace/ ordering` 57 verdi; tsc service ok.
- Criteri: AC2 provato via test unitario; AC1/AC3-AC8 invariati rispetto al ritorno 4 (PASS in test). Capture off => nessuno snapshot (check ctx.captureContent).


## Ritorno 3 (build candidate, TS2300 duplicate logAudit)
- Causa: ROUT-437 (nel candidate) aggiunge la stessa `import { logAudit }` in `api.test.ts` in posizione diversa: il merge teneva due righe.
- Fix: import spostata dopo `catalogFetcher` come in ROUT-437, cosi' il merge produce una sola riga (verificato con `git merge-tree HEAD feature/ROUT-437`: 1 import).
- Verifica: `cd packages/service && npx tsc --noEmit` pulito; `npm test -w @routerly/service -- api audit trace usage` 36 file / 1394 test verdi.
- Da provare in test: i 3 difetti del ritorno 2 (dashboard mostra il testo, stream catturato, audit serializzato).

## Fatto
- **Permessi** `trace:capture` (abilita/disabilita, retention, cancella) e `trace:read` (vede il testo), solo Admin built-in. Shared `Permission`, `roles.ts`, dashboard `ALL_PERMISSIONS`/Ruoli/Notifiche.
- **Switch per sistema**, off di default: `Router.traceContent` (router, orchestrator, passthrough) e nuovo `RoutingProfile.traceContent` (solo chiamate routing/judge del profilo; non attiva i router che lo usano). Cambiare il valore richiede `trace:capture` (403 altrimenti; valore invariato = nessun permesso richiesto, il form lo reinvia sempre). Audit: `trace:capture-enable|disable`, `trace:capture` forbidden.
- **Snapshot per fase** (`trace/snapshots.ts`, sola lettura, copia con structuredClone): `content:received`, `content:preprocessed`, `content:to-provider`, `content:postprocessed`, `content:returned`; si aggiungono a `model:success`/guardrail/thinking che gia' avevano `content`. Streaming: lo stream non e' bufferizzato (non altero timing); risposta dello stream catturata da `model:success`, `postprocessed/returned` solo per JSON.
- **Lettura**: `GET /api/traces/:id`, `GET /api/usage/:id`, SSE `/api/traces/stream` tolgono `content` senza `trace:read`; con il permesso audit `trace:content-view`. Timeline e lista usage gia' senza testo.
- **Retention**: setting `traceContentRetentionHours` (default 24, 0 = mai; PUT /api/settings richiede `trace:capture`, audit `trace:retention-update`); sweep nel modulo usage (ogni 60s) via `stripStoredTraceContent`. **Cancellazione**: `DELETE /api/traces/content[?routerId&traceId]` (audit `trace:content-delete`).
- **Playground**: header `x-routerly-capture: live` → testo sul canale live (e buffer in memoria 5 min), mai scritto sul record usage (`getPersistableTrace`, `liveOnly`); un router con switch proprio persiste comunque. Mostrato nel Debug panel secondo `trace:read`.
- **CLI**: `router edit --[no-]trace-content` (gia' c'era), `profiles update --[no-]trace-content`, `service configure --trace-content-retention-hours`, `report trace-content <id>` (fasi + changed/unchanged), `report trace-content-delete [--router --trace]`.
- **Dashboard**: switch router disabilitato senza `trace:capture` + pulsante "Elimina testo catturato" (tab Generale), switch nel form profilo routing (solo edit), retention + elimina tutto in Impostazioni, vista diff tra snapshot in `TraceLog`, label ruoli (en/it; altre lingue fallback inglese).
- Docs: `docs/api/management.md`, `docs/cli/commands.md`, CHANGELOG.

## Resta / limiti noti
- Non coperti da snapshot dedicato: testo dei passi interni di optimizer/judge guardrail oltre a quanto gia' emesso; .
- Playground: senza `trace:read` il testo semplicemente non appare (nessun avviso dedicato).
- La creazione router ignora `traceContent` (comportamento preesistente): si abilita via update.
- Lo sweep legge l'intero usage.ndjson ogni 60s solo per strip; ok a volumi attuali.
- Casi UAT (on/off, scope, permessi, retention, Playground) da eseguire in fase test: vedi sotto.

## Come provare
- `npm ci --ignore-scripts && npm run build -w packages/shared`
- `npm test -w packages/service -- trace/ api.test profiles usage usageNdjson` · `npm test -w packages/cli -- report service profiles` · `npm test -w packages/dashboard -- TraceLog RouterGeneralTab`
- UAT: (1) router nuovo → `report trace-content <id>` dopo una richiesta: nessun testo (AC1); (2) `router edit X --trace-content` con utente senza `trace:capture` → 403, con permesso ok; altri router restano off (AC3); (3) senza `trace:read` API/CLI/dashboard non mostrano testo; (4) `service configure --trace-content-retention-hours 1` e attesa/`DELETE /api/traces/content` (AC5); (5) Playground: testo nel Debug panel, nessun testo nel record usage dopo la richiesta (AC7); (6) audit: `routerly audit` mostra enable/disable/view/delete (AC8).

## Ritorno 1 (build tsc)
- Fix: `packages/service/src/modules/usage/index.test.ts:69` `usageModule.stop!()` senza argomento (TS2554). Commit 1b2ca72a.
- Verificato: `tsc --noEmit -p packages/service` exit 0; `npm test -w @routerly/service -- usage trace` 17 file / 183 test verdi.
- Da fare in test: deploy sulla box e AC1-AC8 (non eseguiti per build fallita).

## Ritorno 2 (dashboard senza testo, stream, audit)
- **Dashboard (AC2/AC7)**: `TraceEntryRenderer` ora rende `content` con `CapturedContent`: `content:*` mostrano i messaggi come ruolo + testo e il corpo risposta come testo (+ JSON completo collassabile); `model:request` delle chiamate extra mostra i messaggi del prompt; `model:success` mostra `responseText` (stream ed extra); ogni altra entry con `content` (es. `policy:llm`) lo mostra sotto i raw details. Usage record e Playground/Debug Log passano da `TraceLog` → coperti entrambi. Il diff riga per riga di `TraceLog` resta sotto il testo. i18n: `common.trace.capturedText` (en/it, altre fallback en).
- **Streaming (AC2)**: `llmStream` mette il testo accumulato in `model:success.content.responseText` (nessun buffering aggiuntivo, gia' accumulato per la stima token).
- **Chiamate extra (AC2)**: `llmChat` per callType ≠ completion (routing, guardrail, judge) porta `content.messages` su `model:request` e `responseText` su `model:success`, piu' `details.callType`. Il gate del profilo di routing (`publishTrace`) ora fa passare anche gli eventi `model:*` con `callType: 'routing'` (prima li scartava: il modulo era `model`).
- **Audit (AC8)**: `logAudit` serializzato con coda in-process (promise chain): due audit di fila non si perdono piu' (read-modify-write sullo stesso file).
- Test: service `audit trace reverse-proxy/execute routing guardrails api/profiles` verdi; dashboard `src/components` 315 verdi; tsc service ok.
- Prova live: router con traceContent → chat stream:true → `GET /api/usage/<id>` ha `model:success.content.responseText`; dashboard usage/<id> mostra il testo in INGRESS > content:received; 3 PUT rapidi traceContent → nel log 3 `router:update` + 3 `trace:capture-enable`.
- Merge di `release/0.6.1` nel feature (a200f1d5): conflitti risolti tenendo entrambe le parti in `cli profiles update` (`--fallback-strategy` + `--trace-content`), relativo test e locales en/it del form profilo. Verde: cli profiles (73), dashboard ProfileFormPage+TraceEntryRenderer (115), tsc service e dashboard.
