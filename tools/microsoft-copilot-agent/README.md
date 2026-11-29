# Routerly agent for Microsoft 365 Copilot

Custom engine agent: it receives a message from Microsoft 365 Copilot (or Teams)
and answers with a Routerly router, streaming. Node 22.9 or later.

The Copilot side (Entra app, Azure Bot, admin upload of the manifest) and what
reaches Routerly are in [docs/integrations/microsoft-copilot-desktop.md](../../docs/integrations/microsoft-copilot-desktop.md).

```bash
npm ci
cp .env.example .env    # fill ROUTERLY_BASE_URL, ROUTERLY_TOKEN and the Entra values
npm start               # reads .env; messages on POST /api/messages, port PORT (default 3978)
```

Files:

- `index.mjs`: Agents SDK wiring, conversation history (memory only), `/reset`.
- `relay.mjs`: one streaming call to `/v1/chat/completions`, errors and idle timeout. No dependencies.
- `appPackage/manifest.json`: template. Replace the `REPLACE-WITH-...` values and add
  `color.png` (192x192) and `outline.png` (32x32) before zipping it by hand.

Tests: `npx vitest run test/microsoft-copilot-agent.test.ts` from the repository root.
