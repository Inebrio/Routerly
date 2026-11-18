---
title: Quick Start
sidebar_position: 2
---

# Quick Start

From zero to your first routed AI response in under 5 minutes.

---

## Step 1: Install Routerly

```bash
# macOS / Linux — installs v0.6.1
curl -fsSL https://www.routerly.ai/install.sh | bash -s -- --version v0.6.1

# Windows (PowerShell) — installs v0.6.1
powershell -c "& ([scriptblock]::Create((irm https://www.routerly.ai/install.ps1))) -Version v0.6.1"
```

The installer defaults to the **`current`** channel — the latest production-ready release. To install a different channel or a specific version:

```bash
# Latest release (may include pre-releases)
curl -fsSL https://www.routerly.ai/install.sh | bash -s -- --channel latest

# Pin to a specific version
curl -fsSL https://www.routerly.ai/install.sh | bash -s -- --version v0.6.1
```

After the installer finishes, the service is already running (unless you passed `--no-daemon`). Check it with:

```bash
routerly status
```

If it is not running, start it with `systemctl --user start routerly` (Linux) or `launchctl load ~/Library/LaunchAgents/ai.routerly.service.plist` (macOS), or `sc.exe start routerly` from an elevated prompt (Windows). See [Installation](./installation.md#auto-start-configuration).

---

## Step 2: Create Your Admin Account

Open the dashboard:

```
http://localhost:3000/dashboard
```

On first launch you will see the **Setup** screen. Enter an email address and password to create the admin account. This account has full control over all settings.

---

## Step 3: Register a Model

![Models page — add a model by clicking + Add Model or use Discover to pre-fill from the catalog](../assets/screenshot-models.png)

A **model** is a specific LLM available through a provider. You register it once with its API key; Routerly reuses it across all routers.

**Via CLI:**

```bash
# OpenAI
routerly model add --id gpt-5-mini --provider openai --api-key sk-YOUR_KEY

# Anthropic
routerly model add --id claude-haiku-4-5 --provider anthropic --api-key sk-ant-YOUR_KEY

# Ollama (local — no API key needed)
routerly model add --id ollama/qwen3:4b --provider ollama
```

Built-in pricing presets are available for well-known model IDs. If a preset is found, you do not need to specify `--input-price` / `--output-price`.

**Via Dashboard** → **Models** → **+ New Model**: fill in the Model ID, Provider, and API Key. Pricing fields are pre-filled automatically for known models.

---

## Step 4: Create a Router

A **router** is an isolated workspace. It gets its own Bearer token and its own routing configuration.

```bash
routerly router create --name "My App"
routerly router model add "My App" gpt-5-mini
```

`router create` makes an empty router; target models are attached one at a time with `router model add`, which is also where you set the priority and the routing guidance for that model.

`router create` prints your **router token**, a string starting with `sk-rt-`. Save it; you'll use it in your application.

:::warning Token visibility
The router token is shown **only once** after creation. Store it securely. You can generate a new token from the dashboard at any time.
:::

---

## Step 5: Make Your First API Call

Point any OpenAI-compatible SDK at Routerly and use your router token as the API key.

### Python

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:3000/v1",
    api_key="sk-rt-YOUR_ROUTER_TOKEN",
)

response = client.chat.completions.create(
    model="gpt-5-mini",
    messages=[{"role": "user", "content": "Hello!"}],
)
print(response.choices[0].message.content)
```

### TypeScript / Node.js

```typescript
import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: 'http://localhost:3000/v1',
  apiKey: 'sk-rt-YOUR_ROUTER_TOKEN',
});

const response = await client.chat.completions.create({
  model: 'gpt-5-mini',
  messages: [{ role: 'user', content: 'Hello!' }],
});
console.log(response.choices[0].message.content);
```

### curl

```bash
curl http://localhost:3000/v1/chat/completions \
  -H "Authorization: Bearer sk-rt-YOUR_ROUTER_TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"model":"gpt-5-mini","messages":[{"role":"user","content":"Hello!"}]}'
```

---

## Step 6: Check Usage

![Usage page showing total cost, call counts, per-model breakdown, and request log](../assets/screenshot-usage.png)

Open **Usage** in the dashboard or use the CLI:

```bash
routerly report usage          # aggregated by model, this month
routerly report calls --limit 10   # last 10 request records
```

---

## Next Steps

- Add more models → [Concepts: Models](../concepts/models.md)
- Configure routing policies → [Concepts: Routing](../concepts/routing.md)
- Set spending limits → [Concepts: Budgets & Limits](../concepts/budgets-and-limits.md)
- Invite team members → [Dashboard: Users & Roles](../dashboard/users-and-roles.md)
- Try requests in the browser → [Dashboard: Playground](../dashboard/playground.md)
