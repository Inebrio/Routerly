# Server MCP di prova

Server Streamable HTTP senza stato con due strumenti di sola lettura: `echo` (restituisce `text`) e `add` (somma `a` e `b`).

    node tools/mcp-echo-server/index.mjs --port 4790

URL da usare nel gateway: `http://localhost:4790/mcp`. Vedi `docs/guides/mcp-gateway.md`.

## Trasporto stdio

`--stdio` avvia lo stesso server su stdin/stdout, con in più `sleep` (`{ "ms": 5000 }`) per le prove di timeout.

Per provarlo anche con `npx` (senza rete a runtime), chi amministra la macchina lo installa in una cartella dedicata:

    npm install --install-links --prefix /var/lib/routerly-mcp-echo <repo>/tools/mcp-echo-server

e aggiunge a `<ROUTERLY_HOME>/config/mcp-stdio-commands.json`:

    [
      { "id": "echo-node", "label": "Echo (node)", "command": "node", "args": ["<repo>/tools/mcp-echo-server/index.mjs", "--stdio"] },
      { "id": "echo-npx", "label": "Echo (npx)", "command": "npx", "args": ["--no-install", "routerly-mcp-echo", "--stdio"], "cwd": "/var/lib/routerly-mcp-echo" }
    ]

L'utente del service deve poter leggere le due cartelle.
