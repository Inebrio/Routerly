# Server MCP di prova

Server Streamable HTTP senza stato con due strumenti di sola lettura: `echo` (restituisce `text`) e `add` (somma `a` e `b`).

    node tools/mcp-echo-server/index.mjs --port 4790

URL da usare nel gateway: `http://localhost:4790/mcp`. Vedi `docs/guides/mcp-gateway.md`.

## Trasporto stdio

`--stdio` avvia lo stesso server su stdin/stdout, con in più `sleep` (`{ "ms": 5000 }`) per le prove di timeout.

Per collegarlo come server locale (comando e argomenti) vedi `docs/guides/mcp-gateway.md`, «Local servers (stdio)». Installazione in una cartella dedicata:

    npm install --install-links --prefix /var/lib/routerly-mcp-echo <repo>/tools/mcp-echo-server

L'utente del service deve poter leggere la cartella.
