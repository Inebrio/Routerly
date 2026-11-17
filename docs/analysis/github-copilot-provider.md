# Analisi: provider GitHub Copilot (ROUT-656)

Stato: analisi. Nessun codice modificato. Nessuna credenziale usata o scritta.

## 0. Metodo e limiti delle prove

- Fonti ufficiali lette il 2026-11-12 (sezione 11). Dove la pagina ufficiale non copre un punto, il punto e' marcato **[non verificato]** e va confermato.
- **Nessuna prova live eseguita**: `rtr secrets` non contiene un token GitHub/Copilot (solo anthropic, openai). Le chiamate descritte in sezione 1-5 sono quindi conoscenza del comportamento dei client Copilot di terze parti (non documentato ufficialmente) e vanno provate da Carlo con la procedura in sezione 10.
- Gli endpoint `copilot_internal/*` e `api.githubcopilot.com` sono **interni e non documentati**: GitHub non li pubblica come API per terzi e puo' cambiarli senza preavviso.

## 1. Flusso di autorizzazione **[non verificato live]**

1. OAuth device flow GitHub: `POST https://github.com/login/device/code` con `client_id` di un'app registrata e `scope`. Il client_id usato dai plugin editor e' quello delle estensioni ufficiali (non nostro): usarlo equivale a impersonare un editor. Un'OAuth App propria non ottiene automaticamente accesso a Copilot.
2. Polling `POST https://github.com/login/oauth/access_token` (grant `urn:ietf:params:oauth:grant-type:device_code`) -> token utente GitHub (`ghu_...`, lunga durata, revocabile).
3. Scambio: `GET https://api.github.com/copilot_internal/v2/token` con `Authorization: token <ghu>` -> JSON con `token` (breve), `expires_at`, `refresh_in` (~25-30 min), e spesso `endpoints.api` (base URL per piano).
4. Rinnovo: ripetere lo scambio con il token GitHub prima di `refresh_in`. Il token GitHub non scade da solo; se l'organizzazione revoca la licenza lo scambio risponde 403/404.

Dati sensibili: token GitHub = segreto di lunga durata (come un refresh token): va cifrato a riposo con `packages/service/src/lib/crypto-cred.ts`; il token Copilot e' derivato, tenere solo in memoria con scadenza.

## 2. Endpoint e intestazioni per piano **[non verificato live]**

| Piano | Base URL chat | Note |
|---|---|---|
| Individual (Free/Pro/Pro+) | `https://api.githubcopilot.com` | |
| Business | `https://api.business.githubcopilot.com` | |
| Enterprise | `https://api.enterprise.githubcopilot.com` | |

Non cablare l'host: leggere `endpoints.api` dalla risposta dello scambio token (e' il meccanismo che i client usano). Le pagine ufficiali "network settings" rimandano a una "Copilot allowlist reference" per gli host; non elencano gli endpoint qui sopra: da confermare.
Header richiesti dai client: `Authorization: Bearer <token copilot>`, `Copilot-Integration-Id` (es. `vscode-chat`), `Editor-Version`, `Editor-Plugin-Version`, `User-Agent`. Il server filtra per questi: un gateway deve **dichiararsi** con valori propri, e non e' garantito che vengano accettati (vedi rischi).

## 3. Modelli

`GET <base>/models` con gli stessi header: elenco con `id`, `capabilities` (type chat/embeddings, `limits.max_context_window_tokens`, `max_output_tokens`, `supports` tool_calls/streaming/vision), `model_picker_enabled`, `policy.state` (per org: un modello puo' essere disabilitato dall'admin). L'elenco dipende da piano e policy org: va letto a runtime, non cablato. Espone modelli di piu' vendor (OpenAI, Anthropic, Google) dietro lo stesso endpoint. **[non verificato live]**

## 4. Formato richieste

- Chat: `POST <base>/chat/completions`, schema OpenAI-compatibile (messages, tools/tool_calls, `stream: true` SSE con `data: {...}` e `[DONE]`).
- Differenze da OpenAI: header obbligatori (sez. 2); `model` e' un id Copilot (anche `claude-*`, `gemini-*`) tradotto lato GitHub in formato OpenAI; alcuni modelli richiedono `/responses` invece di chat; campi non supportati possono essere ignorati o dare 400; vision richiede header `Copilot-Vision-Request: true`.
- Embeddings: `POST <base>/embeddings` (formato OpenAI) con i modelli di tipo embeddings elencati da `/models`.
- Quindi un adapter OpenAI esistente copre il corpo; cambiano auth (token a scadenza), header e base URL.

## 5. Limiti e errori

- Doc ufficiale (rate limits): limiti temporanei per proteggere capacita' e contrastare abusi; "Check your usage, and adjust frequent or automated request patterns". Nessun codice errore documentato.
- Quote: dal 2026-06 i piani usano un'allowance di **AI credits**; i vecchi piani annuali Pro/Pro+ restano su premium requests con reset il 1 di ogni mese 00:00 UTC. A quota finita: blocco o spesa extra secondo budget impostato.
- Codici attesi (osservati dai client, **non documentati**): 401 token Copilot scaduto (rifare scambio), 403 licenza/policy org, 404 sullo scambio token = nessuna licenza, 429 rate limit (con `Retry-After` quando presente), 400 modello/campo non supportato.

## 6. Integrazione con gli adapter esistenti

Riferimenti letti nel branch `release/0.6.1` (integrato): `ARCHITECTURE.md` (sez. 1, 2, 4), `QUALITY-DEBT.md`, e il codice in `packages/service/src/modules/provider/` (`descriptor.ts`, `custom.ts`, `openai-oauth.ts`), `lib/crypto-cred.ts`, `modules/reverse-proxy/lanes/`.

### 6.1 Cosa esiste
- `custom.ts`: chiama `${model.endpoint}/chat/completions` con `Authorization: Bearer ${model.apiKey}`; accetta solo gli header del client (`opts.headers`), nessun header fisso per connessione e nessun token a scadenza. La `baseUrl` e' statica per modello.
- `openai-oauth.ts`: coppia access/refresh cifrata (`oauthEnc`, `refreshEnc`, `expiresAt`), rinnovo entro 5 minuti dalla scadenza con persistenza della credenziale. Il token Copilot non e' una coppia access/refresh: e' un token breve (~30 min) che si riottiene dal token GitHub di lunga durata con una GET (sez. 1). Il modello dati e il rinnovo di `openai-oauth` non si adattano senza deformarli.
- `descriptor.ts`: `ProviderDescriptor` con `protocol`, `supportLevel`, `compat` (`schemaDropKeywords`, `toolsDefaults`, `dropParams`, `reasoningPassback`) e `hosts`; `getCompatProfile()` assegna a una connessione `custom` il profilo di un provider noto **solo se l'host dell'endpoint e' in `hosts` di un descrittore** (oggi solo `deepseek`).
- Lane verbatim (`oauthForward`, `openaiOAuthForward`): non servono, il client non e' Copilot Chat.

### 6.2 Decisione (metodo ARCHITECTURE.md sez. 2)
**Bisogno:** instradare chat/tools/SSE verso Copilot con un token che scade ogni ~30 min, per un account a tariffa fissa.

**Opzioni**
1. `custom` esteso: connessione `custom` con endpoint `endpoints.api` e `apiKey` incollata. Lo scambio token non esiste: il token scade, serve un processo esterno che riscriva la credenziale. Gli header Copilot non si possono dichiarare. Nessuna garanzia di profilo di compatibilita' (vedi 6.3).
2. `custom` esteso con un hook di rinnovo e header per connessione: aggiunge a `custom` un concetto (token manager) che serve a un solo upstream e a tutti i `custom` pesa.
3. Descrittore dedicato `github-copilot` (protocol `openai`, `supportLevel: 'oauth'`), con un adapter sottile che riusa il client OpenAI-compatibile (`openai.ts`) e aggiunge: token manager (device flow, scambio, rinnovo, cache), `endpoints.api` per piano, header dichiarati; credenziali cifrate con `crypto-cred` come le altre.

**Scelta: opzione 3** (solo se la decisione ROUT-771 e' positiva, vedi raccomandazione D). Principi che decidono: 4 (identita': un account Copilot e' una connessione con provider proprio, non un `custom` con un token usa-e-getta), 2 (estendere prima di aggiungere: si riusa il client OpenAI-compatibile, `crypto-cred` e il registro dei descrittori; non si crea un secondo meccanismo OAuth ne' si deforma `openai-oauth`), 7 (il token GitHub e quello Copilot sono segreti cifrati, mai nei log), 11 (meno concetti: l'opzione 2 aggiunge un concetto a un modulo condiviso per un solo caso). Scartate 1 e 2: la 1 e' inutilizzabile (token a ~30 min) e senza profilo di compatibilita'; la 2 sposta complessita' in `custom`.
**Si rimuove / migra:** niente; non esiste un'integrazione Copilot precedente. Nessuna migrazione di dati, nessun alias (provider nuovo); la voce va nel catalogo dei provider (`Provider` in `shared/src/types/config.ts`) e nelle docs `docs/reference/provider-compatibility.md`.

### 6.3 Mappatura sul modello connessione e identificativi (ARCHITECTURE.md sez. 4, principio 4)
- **Un account e' una connessione.** Un abbonamento Copilot (una persona, un piano) = una connessione `github-copilot` con la credenziale GitHub cifrata. Dall'abbonamento derivano piu' modelli (`gpt-*`, `claude-*`, `gemini-*` esposti da `GET <endpoints.api>/models`), tutti sotto la stessa connessione.
- **Identificativo modello** = `<slug connessione>/<id modello upstream>`, es. `copilot-carlo/gpt-4.1`. Lo slug e' `[a-z0-9-]`, scelto alla creazione, **immutabile**, non derivato da un modello; l'etichetta e' editabile a parte. Se Carlo avesse due abbonamenti (personale e aziendale) lo slug e' il discriminatore tra account. Un secondo inserimento dello stesso account (stesso provider, stesso endpoint, stesse credenziali) e' un duplicato: va unito, non creato (si confrontano le impronte delle credenziali, mai i valori; l'endpoint da solo non prova nulla perche' molti account condividono `api.individual.githubcopilot.com`). L'endpoint per piano (individual/business/enterprise) fa parte dell'identita' dell'account e viene risolto dal token, non digitato.
- **Varianti**: modelli Copilot con lo stesso id upstream ma limiti diversi non esistono come clone; il discriminatore di variante e' definito nel lavoro sugli identificativi, qui non si anticipa. Il catalog sync non aggiunge istanze a connessioni «dedicated».
- **Stato onesto (principio 5)**: costo per token = **sconosciuto/non applicabile**, non 0 (vedi sez. 7); QUALITY-DEBT registra che oggi i costi ignoti sono riportati a 0 nei totali e che un modello senza prezzo e' registrato a 0: il provider Copilot non deve peggiorare la cosa, quindi dipende dal lavoro sul prezzo sconosciuto (ROUT-510) o dichiara il limite.
- **Permessi e parita' (principi 3, 7, 13)**: aggiunta/connessione, stato licenza e quota su API, CLI e dashboard con gli stessi nomi e permessi delle altre connessioni; modulo disattivabile senza errori (limite noto: QUALITY-DEBT «Disabled modules»); errori nel contratto `{ error, message, fields }`.

### 6.4 Effetto di QUALITY-DEBT sulla scelta custom o dedicato
- **«Compat profile by connection host»**: una connessione `custom` ottiene un profilo solo se l'host e' in `hosts` di un descrittore. Con l'opzione 1 `api.individual.githubcopilot.com` / `api.business.githubcopilot.com` / `api.enterprise.githubcopilot.com` non hanno descrittore: nessun profilo, quindi nessun filtro dello schema dei tool. Con l'opzione 3 il profilo e' del provider stesso (`compat` nel descrittore) e vale per tutti i piani, senza dipendere dall'host.
- **«Tool schema keywords on other providers»**: la regola del registro e' aggiungere una parola chiave a `compat.schemaDropKeywords` solo con un 400 reale come prova. Per Copilot **non c'e' evidenza** (nessun token, nessuna prova live). Il descrittore parte quindi **senza** `schemaDropKeywords`, e la prova sui tool (`pattern`, `format`, `$ref`, `oneOf`, `const`, ecc., come per gli altri provider) e' un criterio dello spike ROUT-772 e di ROUT-774; Copilot instrada anche a modelli di terzi (Claude, Gemini) quindi il comportamento puo' dipendere dal modello. Se emergono 400, la parola chiave si aggiunge al descrittore.
- **«Reasoning round-trip» (ROUT-704)**: Copilot espone modelli con ragionamento; se richiedono il ritorno del ragionamento (`reasoningPassback`) lo si dichiara nel descrittore solo dopo prova; va verificato con la matrice di `docs/reference/provider-compatibility.md` sez. 3. Fino ad allora e' un limite dichiarato, non un'ipotesi.
- **«Migrations»/«Model ids»**: provider nuovo, nessuna migrazione; l'id segue il formato nuovo, non il vecchio (`provider/model/model`).
- **Test**: mock del server Copilot (scambio token, chat, SSE, 401 a scadenza, 404 senza licenza) in `modules/conformance`, con prova su dati realistici (principio 10), non solo fixture.

## 7. Costi (abbonamento a tariffa fissa)

Il costo per token non esiste: l'abbonamento e' fisso e il consumo e' in allowance (AI credits / premium requests con moltiplicatori per modello, **moltiplicatori non documentati nelle pagine lette**). Proposta: `cost` a 0 nel modello, un contatore di richieste per finestra mensile (reset 1 del mese 00:00 UTC) e un budget in richieste sul modello; avviso/stop prima dell'esaurimento, per evitare spesa extra a carico dell'organizzazione.

## 8. Termini d'uso e policy

**Cosa dicono le fonti ufficiali (lette):**
- Governance: Business/Enterprise acquistati da GitHub -> *GitHub Generative AI Services Terms*; via Microsoft -> *Product Terms*; altri utenti -> GitHub Terms of Service sez. J (AI Features). (GitHub Terms for Additional Products and Features, sezione "GitHub Copilot")
- ToS sez. B.3: un login puo' essere usato da una sola persona; un account macchina e' ammesso solo per task automatizzati e il proprietario risponde delle sue azioni. B.4: responsabile di tutta l'attivita' sull'account.
- ToS sez. H: "You may not share API tokens to exceed GitHub's rate limitations"; GitHub decide a propria discrezione cosa e' uso abusivo/eccessivo.
- Rate limits Copilot: invitano ad adattare "frequent or automated request patterns".

**Consentito (probabile):** uso personale di Copilot tramite client/editor supportati; Copilot SDK/CLI e integrazioni ufficiali; estensioni Copilot (agenti) via canali ufficiali.

**Non consentito / a rischio:** condividere il token di un singolo account tra piu' persone o tenant tramite il gateway (B.3, H); usare il client_id o gli header di un editor ufficiale per presentarsi come tale; usare Copilot come backend di inferenza generico rivenduto o condiviso; aggirare i limiti. Le pagine lette **non** contengono un divieto o permesso esplicito per "gateway/proxy di terze parti": **[non verificato]**; i termini completi (Generative AI Services Terms, Acceptable Use Policies, Product Terms) vanno letti nel testo integrale.

**Cosa deve confermare Carlo (con policy org e account manager GitHub):**
1. L'organizzazione consente l'uso di Copilot fuori da editor/CLI ufficiali, per iscritto?
2. L'admin ha attivato/limitato modelli di terzi e funzioni preview? Sono consentiti token personali su macchine server?
3. Quali termini si applicano al suo contratto (GitHub diretto o Microsoft)?
4. Il traffico passa da un gateway che registra prompt: e' compatibile con la policy dati/Copilot di org?
5. Una sola persona usa il gateway con il proprio token (single-user), o piu' utenti?

## 9. Rischi

- **Violazione ToS/AUP** per uso da client non ufficiale con credenziali di editor: sospensione della licenza Copilot, o dell'account GitHub aziendale (impatto su tutta l'attivita' di Carlo sulla org).
- **Account aziendale:** la revoca coinvolge l'org; i log di uso sono visibili all'admin; possibile violazione di compliance interna.
- **Instabilita':** endpoint interni non documentati, cambiabili o bloccati (header/Integration-Id).
- **Segreti:** token GitHub di lunga durata; fuga = accesso a Copilot e possibilmente ad altre risorse secondo scope.
- **Costi nascosti:** AI credits/premium requests extra se il budget org lo consente.

## 10. Procedura di prova per Carlo (da eseguire solo dopo conferma policy)

Con un token su macchina propria, senza incollarlo in file/log: `curl -s -H "Authorization: token $GH" https://api.github.com/copilot_internal/v2/token | jq 'del(.token)'` (verifica `expires_at`, `refresh_in`, `endpoints`); poi `GET <endpoints.api>/models` con header Copilot e `jq '.data[].id'`. Salvare solo la forma (campi) redatta, mai il token.

## Alternative e raccomandazione

| Opzione | Pro | Contro |
|---|---|---|
| A. Provider `github-copilot` completo (device flow + token manager) | Integrazione nativa, modelli multi-vendor, costo fisso | Endpoint non documentati; rischio ToS/AUP e revoca; account aziendale |
| B. Solo `custom` OpenAI con token incollato a mano | Zero codice | Token dura ~30 min: inutilizzabile; stessi rischi ToS |
| C. Nessun provider; usare Copilot solo da client ufficiali (e, se serve un agente, le estensioni/SDK ufficiali) | Nessun rischio ToS | Niente routing/budget Routerly su Copilot |
| D. Provider dietro flag "sperimentale, single-user, off di default", dopo conferma scritta | Valore per Carlo, rischio confinato | Richiede conferma policy e manutenzione |

**Raccomandazione:** C ora; D solo se Carlo ottiene conferma scritta (sezione 8, punti 1, 3, 5). A non va fatto per un account aziendale senza quella conferma. B scartata.

## Proposta sotto-item (Backlog, stato "Da decidere")

1. Decisione: conferma policy/ToS Copilot con l'organizzazione (Carlo) - prerequisito di tutti gli altri.
2. Spike: prova live read-only di scambio token e `/models` (procedura sez. 10), con redazione.
3. Provider `github-copilot`: token manager (device flow, scambio, rinnovo, cifratura con crypto-cred) + mock conformance.
4. Provider: chat/completions, tools, SSE, embeddings con base URL per piano e header dichiarati.
5. Costi/quota: modello a tariffa fissa, contatore richieste mensile, budget e avvisi.
6. Dashboard + CLI: aggiunta/connessione provider (device flow guidato), stato licenza e quota.
7. Hardening: flag sperimentale off di default, audit, messa in guardia ToS in UI.

Creati su Plane in Backlog «da-decidere»: ROUT-771 (1), ROUT-772 (2), ROUT-773 (3), ROUT-774 (4), ROUT-775 (5), ROUT-776 (6), ROUT-777 (7). Dopo l'analisi della sezione 6: il 3 include il descrittore `github-copilot` con slug connessione immutabile e deduplica per impronta credenziali; il 4 include la prova dei tool schema (QUALITY-DEBT «Tool schema keywords»); il 5 dichiara costo sconosciuto, non 0.

## 11. Fonti (docs.github.com)

Lette il 2026-11-12; raggiungibilita' degli URL (con eventuale redirect) riverificata il 2026-11-17. Gli endpoint `copilot_internal/*` e `api.githubcopilot.com` non hanno fonte ufficiale (sez. 0).

| Pagina | URL | Letta il | Usata in |
|---|---|---|---|
| GitHub Terms for Additional Products and Features (sez. GitHub Copilot) | https://docs.github.com/en/site-policy/github-terms/github-terms-for-additional-products-and-features | 2026-11-12 | sez. 8 |
| GitHub Terms of Service (sez. B, H, J) | https://docs.github.com/en/site-policy/github-terms/github-terms-of-service | 2026-11-12 | sez. 8, 9 |
| Rate limits / usage limits di Copilot (il vecchio percorso `copilot/concepts/rate-limits` reindirizza qui) | https://docs.github.com/en/copilot/concepts/billing-and-usage/individuals/usage-limits | 2026-11-12 | sez. 5 |
| Monitor premium requests (il vecchio percorso `copilot/how-tos/manage-and-track-spending/monitor-premium-requests` reindirizza qui) | https://docs.github.com/en/copilot/reference/copilot-billing/request-based-billing-legacy/monitor-premium-requests | 2026-11-12 | sez. 5, 7 |
| Gestire l'accesso a Copilot per l'organizzazione | https://docs.github.com/en/copilot/how-tos/administer-copilot/manage-for-organization/manage-access | 2026-11-12 | sez. 2, 8 |
| Network settings di Copilot | https://docs.github.com/en/copilot/concepts/security-governance-and-network-settings/network-settings | 2026-11-12 | sez. 2 |
