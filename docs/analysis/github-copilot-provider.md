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

Esistenti: `modules/provider/openai-oauth.ts`, `anthropic-oauth.ts` (provider), lane `modules/reverse-proxy/lanes/oauthForward.ts` e `openaiOAuthForward.ts` (inoltro verbatim con token OAuth sostituito all'`Authorization`), `lib/crypto-cred.ts` (cifratura a riposo), `modules/conformance`.

Valutazione senza forzare l'architettura:
- Il corpo e' OpenAI-compatibile: si puo' riusare il provider `openai`/`custom` con `baseUrl` dinamico.
- Manca pero' un **token manager** (scambio + rinnovo + header fissi): non e' un OAuth standard (access/refresh), quindi `*-oauth.ts` non si adatta senza deformarlo. Raccomandato un provider dedicato `github-copilot` che incapsula: device flow, cache del token Copilot, `endpoints.api`, header, e delega la chiamata al client OpenAI-compatibile.
- Lane verbatim: non necessario (il client non e' Copilot Chat); usare il percorso provider normale.
- Conformance: aggiungere un mock del server Copilot (scambio token + chat + SSE + 401 a scadenza) per i test, come per gli altri provider.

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

Creazione effettiva su Plane: la CLI `rtr2` di sessione non offre un comando di creazione item; vedi commento sull'item (AC3 da completare da chi ha accesso).

## 11. Fonti (docs.github.com)

- site-policy/github-terms/github-terms-for-additional-products-and-features (sezione GitHub Copilot)
- site-policy/github-terms/github-terms-of-service (sez. B, H, J)
- copilot/concepts/rate-limits
- copilot/how-tos/manage-and-track-spending/monitor-premium-requests
- copilot/how-tos/administer-copilot/manage-for-organization/manage-access
- copilot/concepts/network-settings
