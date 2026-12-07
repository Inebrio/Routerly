---
title: Claude Code
sidebar_label: Claude Code
---

# Claude Code

[Claude Code](https://docs.claude.com/en/docs/claude-code) is Anthropic's
official CLI coding agent. It speaks the Anthropic Messages wire format and
reads its provider settings from a JSON config file.

**Support state:** `auto-configurable`. `routerly clients configure` writes
this file for you.
**Config file:** `~/.claude/settings.json` (JSON)
**Wire format:** Anthropic

---

## Auto-configure (recommended)

With the [CLI](../../cli/commands.md#routerly-clients) installed and logged in:

```bash
routerly clients configure claude-code --router <your-router>
```

This mints a router token (or reuses one you pass with `--token`), backs
up your existing `~/.claude/settings.json`, and merges in the `env` block
below, every other key already in the file is left untouched.

Minting a new token requires `router:write` permission on the target
router (use `--token <existing-token>` to skip this).

## Manual configuration

Open `~/.claude/settings.json` and merge in:

```json
{
  "env": {
    "ANTHROPIC_BASE_URL": "http://localhost:3000",
    "ANTHROPIC_AUTH_TOKEN": "sk-rt-YOUR_ROUTER_TOKEN",
    "CLAUDE_CODE_GATEWAY_HINT_HEADERS": "1"
  }
}
```

`CLAUDE_CODE_GATEWAY_HINT_HEADERS` makes Claude Code say which requests are side requests (classifier, titles), so
Routerly [recognises them](../../concepts/routing.md#accessory-requests) without sending their text to a routing model.

To serve these requests with a model of your choice and no routing model at all, turn on
**Accessory requests without AI routing** in the router's **General** tab
([how it works](../../concepts/routing.md#accessory-requests-rule)). Use a Claude model there: when Claude Code
checks the safety of a command in auto mode through Routerly, this is the model that judges it.

**Auto mode.** By default recent Claude Code versions ask Anthropic's server to check the safety of each action in
auto mode, and through a gateway Claude Code may answer that auto mode cannot check actions in this session. Set
`CLAUDE_CODE_AUTO_MODE_SERVER=0` next to the variables above: Claude Code then runs the check itself, as model
requests sent through Routerly (checked with Claude Code 2.1.334). Routerly recognises them as accessory requests of
kind classifier and serves them by the rule above; the verdict of that model decides whether the command runs or is
blocked. With the rule off they are routed like any other request.

`ANTHROPIC_BASE_URL` has no `/v1` suffix. Claude Code talks to the root of
the Anthropic-compatible endpoint. Replace `http://localhost:3000` with your
Routerly instance's URL and `sk-rt-YOUR_ROUTER_TOKEN` with a router token
(create one on the [Routers](../../dashboard/routers.md) page, or let
`clients configure` mint one for you).

## Provider compatibility

Claude Code sends its full tool set on every request, so a provider is only
usable here if tool calls survive the round trip. Verified end to end with the
real `claude` binary (a prompt that forces a `Read` tool call, then the answer):

| Connection provider | Works |
|--|--|
| `anthropic` (API key) | yes, verbatim pass-through |
| `anthropic-oauth` (Pro/Max) | yes. Routerly drops the `context-1m` beta, which a subscription token cannot use |
| `openai` (API key) | yes |
| `openai-oauth` (ChatGPT subscription) | yes. The Codex Responses backend is mapped to and from the Anthropic format, tool calls included |
| `gemini` | yes. Replayed tool calls are stamped with the placeholder thought signature Gemini 3 requires |
| `deepseek` | yes |
| local models via `ollama` | wire format works; whether the model follows Claude Code's system prompt depends on the model |

## Undo

Every `configure` run prints a `Backup ID`. Restore the file to its exact
prior state with:

```bash
routerly clients undo <backupId>
```

See [CLI: `routerly clients`](../../cli/commands.md#routerly-clients) for the full command
reference, including `inspect` (check current status) and `doctor` (check
service reachability).
