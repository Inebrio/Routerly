# HANDOFF ROUT-1058 — Quota models last (quotaLastResort)

## Cosa è stato fatto
- Shared: `isQuotaBasedConnection` (una sola definizione: `quotaBased` esplicito vince; altrimenti provider a abbonamento `anthropic-oauth|openai-oauth|github-copilot`; altrimenti una finestra dichiarata non `rolling`). Campi `RouterConfig.quotaLastResort` e `ProviderConnection.quotaBased`, opzionali, assenti = off/derivato. Nessuna migrazione: l'assenza non ha effetto (L12).
- Service: `routing/router.ts` aggiunge il motivo `quota-last-resort` alla stessa mappa `demoteReasons` usata dalle policy (stesso meccanismo `demotes`: mai escluso, le esclusioni vincono, il pool non si svuota). La richiesta esplicita (`model-preference` required) e il pin del tool-loop non passano da qui. Trace `router:quota-model` con `phase: demoted` (modello, connessione, motivo) e `phase: chosen` (modello a quota servito perché non resta altro; anche nel bypass del candidato singolo).
- API: `POST|PUT /api/routers` accettano `quotaLastResort` (400 `validation_failed` se non booleano; `true` su passthrough/orchestrator = 400; cambio di kind = drop del valore). `POST|PATCH /api/connections` accettano `quotaBased` (boolean; `null` = torna al derivato).
- MCP: strumento nuovo `set_router_quota_last_resort` (scope write, `router:write`); `list_routers` espone `quotaLastResort`.
- CLI: `router create|edit --quota-last-resort / --no-quota-last-resort` (create scrive `true` esplicito per i router di kind router); `router show` ha la riga dedicata. `connections add|edit --quota-based / --no-quota-based`, `edit --clear-quota-based`, `connections show` riga "Quota-based".
- Dashboard: General tab, switch in primo piano (fuori da «Impostazioni avanzate») solo per i router di kind router; `RouterCreateForm` con lo stesso `Toggle`, acceso di default; ConnectionFormPage con `TriStateToggle` (Automatico / Basato su quota / Non basato su quota) nella prima sezione, accanto a Catalog sync; `TraceEntryRenderer` mostra `router:quota-model`.
- i18n: 11 chiavi in tutte le 41 lingue (routers.general.form.quotaLastResort{,Hint,Toggle}, connections.form.quotaBased.{label,hint,automatic,yes,no}, common.trace.quota.lastResort{Title,Demoted,Chosen}).
- Docs: docs/api/management.md (campo, connessione, strumento MCP), docs/cli/commands.md, docs/concepts/mcp.md, docs/concepts/routing.md (sezione «Quota models last»), ARCHITECTURE.md e DESIGN.md (inventario), CHANGELOG.md (Unreleased, Added).

## Decisioni (con principio)
- Opzione B del piano: campo router + demote nel meccanismo esistente. È una preferenza del router, non una policy: evita una logica parallela (principi 2 e 11). `quota-reserve` resta com'è.
- `quotaBased` sulla connessione a tre stati (derivato / sì / no): il «non dichiarato» è diverso da «no» (principi 5 e 6 di DESIGN). La UI usa il `TriStateToggle` esistente.
- Creazione da dashboard e CLI scrive `quotaLastResort: true` esplicito (decisione del piano). Anche `POST /api/routers` senza il campo (kind router) scrive `true` esplicito; `false` esplicito resta false; passthrough/orchestrator senza campo; il PUT non aggiunge mai il campo (router esistenti invariati). Nota: è un default «acceso» in apparente conflitto con L12; vale solo per il form di creazione, visibile e disattivabile. I router esistenti non cambiano.
- Trace renderer: un box dedicato, come per `router:demotes`.

## Criteri
1. Router Claude (subscription/quota) + DeepSeek + Ollama sani non sceglie Claude per primo: `routing/quota-last-resort.test.ts` «a healthy Claude subscription is not served first…». E2E: trace `router:demotes {"claude-sub":["quota-last-resort"]}`, `router:result final[0] = deepseek-chat` (mock upstream).
2. Con modello richiesto esplicitamente Claude vince: `quota-last-resort.test.ts` «an explicitly requested model is served…».
3. Se restano solo modelli a quota viene servito: `quota-last-resort.test.ts` «a quota model is served when it is the only one left» (trace `phase: chosen`).
4. Test 403 per ruolo sola lettura: `api/quota-based.test.ts` («returns 403 to a user without router:write», «forbids … connections:manage with 403»); MCP: `write.test.ts` rifiuta non-booleano e kind diverso.
5. Tutti i test verdi: vedi sotto, con un'eccezione pre-esistente.

## Superfici
- service: copre: decisione di routing in routing/router.ts (quota-last-resort in demoteReasons, trace router:quota-model) e definizione condivisa in shared.
- api: copre: POST/PUT /api/routers (quotaLastResort), POST/PATCH /api/connections (quotaBased), validazione 400 e 403.
- mcp: copre: strumento set_router_quota_last_resort e campo quotaLastResort in list_routers (test write/read/index).
- cli: copre: router create/edit/show e connections add/edit/show con i flag descritti sopra.
- dashboard: copre: General tab, form di creazione router, form connessione (TriStateToggle), renderer della trace, 41 lingue.
- permessi: copre: router:write per quotaLastResort (API, MCP, CLI, dashboard General e create); connections:manage per quotaBased (API, CLI, dashboard form). Nessun permesso nuovo.
- ruoli: copre: admin e operator hanno router:write e connections:manage (BUILT_IN_ROLES); viewer no, quindi 403 per le scritture; i token MCP ereditano i permessi dell'utente.

## Permessi e ruoli (per ogni superficie nuova o cambiata)
- POST/PUT /api/routers (quotaLastResort): router:write. Ruoli: admin, operator. Test positivo e 403 (viewer): api/quota-based.test.ts.
- POST/PATCH /api/connections (quotaBased): connections:manage. Ruoli: admin, operator. Test 400 e 403 (connections:read): api/quota-based.test.ts.
- MCP set_router_quota_last_resort: router:write, scope write. Ruoli con il permesso: admin, operator; viewer no. Test: mcp/tools/write.test.ts (tipo, valore, kind).
- MCP list_routers: router:read (invariato), espone il campo. Test: mcp/tools/read.test.ts.
- CLI router create/edit: router:write (via API). CLI connections add/edit: connections:manage (via API). Test: router.test.ts e connections.test.ts (flag, mutua esclusione, body).
- Dashboard General tab e form di creazione: router:write (campo in sola lettura senza il permesso, come gli altri campi della tab). Test: RouterGeneralTab.test.tsx (switch, salvataggio, nascosto per orchestrator).
- Dashboard ConnectionFormPage: connections:manage (`disabled={!canManage}` sul TriStateToggle). Test: ConnectionFormPage.test.tsx (tri-state, null, false).

## Test
- Mirati, verdi: quota-last-resort.test.ts (8), shared quota-based.test.ts (5), api quota-based.test.ts (7), mcp write/read/index, CLI connections, dashboard RouterGeneralTab (38), RouterFormShared.create + RouterCreateForms (11), ConnectionFormPage (49), TraceEntryRenderer (148), i18n + languages + locales (483), root test/sentence-case (169), router.test + quota-reserve-engine (90).
- Typecheck `tsc --noEmit` verde su shared (build), service, cli, dashboard.
- Suite completa, una volta: shared 276/276; service 6216 verdi (17 skipped, già skipped); dashboard 4000/4000; root 340 verdi (29 skipped).
- Eccezione trovata e corretta: `packages/cli/src/commands/router.test.ts` «pii list … reversible shows … (ROUT-810)» falliva su questo devbox perché la tabella contiene i codici colore di chalk (dipende dal terminale: passa con FORCE_COLOR=0, fallisce con colori attivi, anche su HEAD). Il test ora confronta il testo senza codici ANSI (commit a3064ca1, test-only, nessuna modifica di comportamento). Verificato con colori on, off e FORCE_COLOR=1; CLI intera 1824/1824.
- Test di `npm test` sul devbox: la guardia di rtr esegue la suite intera; l'esito di advance precedente riportava "suite unitaria rossa" con solo rumore di mock (migrateMemberOrigin, già presente in server.test.ts e server.telemetry.test.ts e verde in locale). Non ho l'output completo del devbox: se persiste, controllare il log di advance sul devbox.
- Lint: eslint pulito sui file miei. Gli errori rimasti in RouterGeneralTab.tsx (Trans) e api.ts (generateRawToken, provider) sono già presenti in HEAD~1.

## Verifica end-to-end
- Servizio avviato dal worktree (`packages/service/dist/index.js`) su porta 4517 con ROUTERLY_HOME temporanea (/tmp/rtr1058/home). Upstream simulato locale su 4601 (solo test, nessun provider reale). Primo admin via `/api/setup/first-admin`, lingua utente `it`.
- Creati: due modelli `custom` (deepseek-chat, claude-sub); connessione di claude-sub marcata `quotaBased: true` via PATCH; router «Quota E2E» con `quotaLastResort: true`.
- Richiesta gateway (`POST /v1/chat/completions`, model `auto`): servita `deepseek-chat` (log del mock: solo quel modello chiamato). Trace: `router:quota-model {phase: demoted, models:[{model: claude-sub, connection: custom-2, reason: quota-last-resort}]}`, `router:demotes {claude-sub: [quota-last-resort]}`, `router:result final: [deepseek-chat, claude-sub (demoted)]`.
- Servizio e mock fermati dopo la prova.
- NON provato: gli screenshot. Chromium di Playwright non parte (librerie di sistema mancanti: libnspr4, libnss3, libasound), il browser MCP non trova /opt/google/chrome, e /opt/routerly/evidence non esiste né è scrivibile su questo devbox. Quindi nessuno screenshot in chiaro/scuro e nessun confronto a vista con le pagine gemelle. La UI è coperta dai test DOM (ruoli, stati, salvataggio) e dalla lettura dei gemelli. Da fare da Test o da chi ha il browser: screenshot in italiano, chiaro e scuro, General tab del router, form connessione, box quota della trace.

## Note per il Test
- Pagine di riferimento usate: RouterGeneralTab (campi booleani con `form-group` + `Toggle`), ConnectionFormPage (sezione catalog sync), ModelFormPage (TriStateToggle per le capacità).
- Lo stato `quotaBased` non compare nella lista Connessioni, solo nel form e in `connections show`: scelta minimale, da valutare.
- `quota-reserve` e `quota-first` restano invariati.

## Ritorno AC1 (fix)
- Causa: le lane (`candidate-loop.ts`) riordinano i candidati per weight decrescente; il gruppo declassato era classificato a parte e i suoi weight potevano superare quelli dei non declassati (Claude weight 2), annullando il declassamento.
- Correzione: in `routing/router.ts` il weight dei declassati e' limitato al minimo dei non declassati (il sort stabile li lascia in coda). Test: `quota-last-resort.test.ts` «the lanes reorder candidates by weight…». Regressione routing (968) e reverse-proxy (556) verdi, tsc service verde.
- Il bug riguardava anche i declassati per health/resilience (stesso gruppo): ora coerenti.
