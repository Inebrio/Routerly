---
title: MCP Gateway, passo per passo (italiano)
---

# MCP Gateway, passo per passo

Collegherai il server di prova incluso in Routerly, offrirai il suo strumento `echo` tramite un
gateway e lo chiamerai da un client MCP. Una decina di minuti. Concetti: [MCP Gateway](../concepts/mcp-gateway.md).

## I quattro elementi

- **MCP di Routerly** (`/mcp`): gli strumenti propri di Routerly, per gli agenti. Non cambia.
- **Server MCP collegato**: un server esterno raggiunto da Routerly (URL, intestazioni cifrate, timeout, tetto della risposta, strumenti accesi uno per uno in Lettura o Scrittura). Un server non ha limiti né profili di sicurezza propri.
- **Gateway**: un endpoint con un nome (`/mcp/gateways/<id>`) che offre ai client alcuni strumenti dei server collegati. Si accede **con secret** (predefinito) oppure **aperto** (solo per scelta esplicita, con conferma).
- **Permessi e ruoli** (`mcpgw:read`, `mcpgw:manage`, `mcpgw:use`): chi può *configurare*. Sono un livello separato: chi può *chiamare* un gateway lo decide la sua modalità di accesso.

## 1. Avvia il server di prova

```bash
node tools/mcp-echo-server/index.mjs --port 4790
```

Offre due strumenti di sola lettura: `echo` (restituisce `text`) e `add` (somma `a` e `b`) su `http://localhost:4790/mcp`.

## 2. Collegalo

**Dashboard**: MCP Gateway › Server collegati › **Aggiungi server MCP** › **Server di prova Routerly (echo)** dal catalogo. Il modulo è precompilato: nome, identificatore `echo`, URL `http://localhost:4790/mcp`. Salva, poi **Scopri strumenti** e **Accendi gli strumenti suggeriti** (`echo` in Lettura) e salva di nuovo.

**CLI**:

```bash
routerly mcp-server add echo --from-catalog routerly-echo
routerly mcp-server discover echo
routerly mcp-server tool enable echo echo
```

## 3. Crea un gateway e un secret

```bash
routerly mcp-gateway add demo --label "Demo"
routerly mcp-gateway expose demo echo/echo
routerly mcp-gateway secret add demo "Il mio client"   # stampa il valore UNA SOLA VOLTA: copialo
```

Nella dashboard: Gateway › **Aggiungi gateway**, spunta `echo__echo` in *Strumenti esposti*, Salva; poi **Aggiungi secret** e copia il valore (non verrà più mostrato: si conserva solo l'hash).

## 4. Chiamalo

```bash
curl -s http://localhost:3000/mcp/gateways/demo \
  -H "Authorization: Bearer $SECRET" -H "Content-Type: application/json" -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"echo__echo","arguments":{"text":"ciao"}}}'
```

La risposta contiene `ciao`. Per Cursor e client simili incolla la configurazione che la pagina del gateway mostra in **Collega un client**.

## 5. Guardalo, limitalo, revocalo

- **Usage › Chiamate** (filtro **MCP**): una riga per chiamata con gateway, strumento, esito, durata e chi ha chiamato (il nome del secret, l'utente oppure **Anonimo**).
- Un limite: `routerly mcp-gateway secret edit demo <idSecret> --limit calls:period:hourly:5`; la 6ª chiamata nell'ora viene rifiutata con `budget_exceeded`.
- Revoca: `routerly mcp-gateway secret revoke demo <idSecret>`; la richiesta successiva riceve 401.

## Un server con accesso (OAuth)

```bash
node tools/mcp-echo-server/index.mjs --oauth        # http://localhost:4791/mcp
```

**Dashboard**: **Aggiungi server MCP** › **Server di prova Routerly (OAuth)** › Salva › **Autorizza** › **Consenti** nella pagina del provider di prova. Lo stato diventa **Collegato**; poi **Scopri strumenti** come sopra.

**CLI**:

```bash
routerly mcp-server add firmato --from-catalog routerly-echo-oauth
routerly mcp-server oauth connect firmato       # apri l'indirizzo stampato e approva
routerly mcp-server discover firmato
```

I servizi reali (Linear, Notion, Sentry, Atlassian, …) si aggiungono allo stesso modo con **Un altro server**, il loro URL MCP e **Usa OAuth**. L'account usato è quello di chi autorizza: tutti i client del gateway agiscono con quello. I token sono cifrati, rinnovati da Routerly e mai visibili ai client. Prima imposta l'**URL pubblico** di Routerly. Dettagli: [OAuth](../concepts/mcp-gateway.md#oauth).

## Cosa si configura e cosa è fisso

| Configurabile da interfaccia, CLI e API | Fisso |
|---|---|
| Limite di chiamate per periodo o finestra mobile, su ogni secret | Argomenti: al massimo 100 KB, verificati sullo schema dello strumento |
| Timeout per chiamata e tetto della risposta | Al massimo 10 chiamate contemporanee per server |
| Strumento Spento / Lettura / Scrittura | Una sessione breve per chiamata |
| Modalità di accesso, esposizione, nome, scadenza e ambito dei secret | Tutti gli indirizzi consentiti: LAN, localhost e link-local |

**Permessi** (pagina Ruoli): `mcpgw:read` vede la sezione (secret mai con il valore); `mcpgw:manage` crea e modifica server, gateway, secret, strumenti e limiti dei secret; `mcpgw:use` serve solo per chiamare un gateway con un **token personale** (non con un secret). Admin e Operator hanno tutti e tre, Viewer solo `mcpgw:read`. Ogni modifica compare nell'Audit Log con utente e dettaglio.

## Attenzione: rete interna

I server su LAN e localhost sono sempre consentiti: chi ha `mcpgw:manage` può far raggiungere a Routerly qualsiasi servizio interno, e con un gateway **aperto** chiunque raggiunga l'endpoint ne chiama gli strumenti, senza identità (le chiamate sono registrate come anonime). Anche gli indirizzi link-local e di metadata cloud (169.254.x.x) sono consentiti (decisione del 25/11): su un host cloud chi ha `mcpgw:manage` può puntare un server al servizio di metadata dell'istanza. Assegna `mcpgw:manage` solo a ruoli fidati.

