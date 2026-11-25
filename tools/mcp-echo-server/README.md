# Server MCP di prova

Server Streamable HTTP senza stato con due strumenti di sola lettura: `echo` (restituisce `text`) e `add` (somma `a` e `b`).

    node tools/mcp-echo-server/index.mjs --port 4790

URL da usare nel gateway: `http://localhost:4790/mcp`. Vedi `docs/guides/mcp-gateway.md`.
