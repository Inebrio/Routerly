# Server MCP di prova

Server Streamable HTTP senza stato con due strumenti di sola lettura: `echo` (restituisce `text`) e `add` (somma `a` e `b`).

    node tools/mcp-echo-server/index.mjs --port 4790

URL da usare nel gateway: `http://localhost:4790/mcp`. Vedi `docs/guides/mcp-gateway.md`.

## Con OAuth

    node tools/mcp-echo-server/index.mjs --oauth            # porta 4791

Lo stesso `/mcp` protetto da un Authorization Server in memoria: discovery, registrazione dinamica, PKCE, pagina «Consenti / Nega», token con rotazione, revoca.

- `--token-ttl <s>`: durata dell'access token (default 3600).
- `--no-dcr`: nessuna registrazione dinamica. Client già noto: `routerly-test`, segreto `routerly-test-secret`; `--redirect-uri` se l'URL pubblico di Routerly non è `http://localhost:3000`.
- `GET /admin/stats` mostra token emessi, rinnovi e revoche; `POST /admin/revoke-all` toglie ogni accesso.

Il log stampa i token emessi: serve solo al collaudo.

## Trasporto stdio

`--stdio` avvia lo stesso server su stdin/stdout, con in più `sleep` (`{ "ms": 5000 }`) per le prove di timeout.

Per collegarlo come server locale (comando e argomenti) vedi `docs/guides/mcp-gateway.md`, «Local servers (stdio)». Installazione in una cartella dedicata:

    npm install --install-links --prefix /var/lib/routerly-mcp-echo <repo>/tools/mcp-echo-server

L'utente del service deve poter leggere la cartella.
