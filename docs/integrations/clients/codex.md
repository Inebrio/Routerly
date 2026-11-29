---
title: Codex
sidebar_label: Codex
---

# Codex

[Codex](https://developers.openai.com/codex) is OpenAI's CLI coding agent.
It speaks the OpenAI wire format and reads its provider settings from a TOML
config file.

**Support state:** `auto-configurable`. `routerly clients configure` writes
this file for you.
**Config file:** `~/.codex/config.toml` (TOML)
**Wire format:** OpenAI

---

## Auto-configure (recommended)

With the [CLI](../../cli/commands.md#routerly-clients) installed and logged in:

```bash
routerly clients configure codex --router <your-router>
```

This mints a router token (or reuses one you pass with `--token`), backs
up your existing `~/.codex/config.toml`, and adds the block below. If
`CODEX_HOME` is set, the file is `$CODEX_HOME/config.toml`. Any
other provider or setting already in the file is left untouched.

Minting a new token requires `router:write` permission on the target
router (use `--token <existing-token>` to skip this).

## Manual configuration

Open `~/.codex/config.toml` and add:

```toml
model_provider = "routerly"

[model_providers.routerly]
name = "Routerly"
base_url = "http://localhost:3000/v1"
wire_api = "responses"
experimental_bearer_token = "sk-rt-YOUR_ROUTER_TOKEN"
```

`base_url` includes the `/v1` suffix. Replace `http://localhost:3000/v1`
with your Routerly instance's URL and `sk-rt-YOUR_ROUTER_TOKEN` with a
router token (create one on the [Routers](../../dashboard/routers.md)
page, or let `clients configure` mint one for you).

## Codex desktop app

The Codex mode of the ChatGPT desktop app reads the same
`~/.codex/config.toml`, so the block above routes it too. See
[ChatGPT Desktop](./chatgpt-desktop.md), which also covers the verification
steps: that path is not yet verified on the real app.

## Undo

Every `configure` run prints a `Backup ID`. Restore the file to its exact
prior state with:

```bash
routerly clients undo <backupId>
```

See [CLI: `routerly clients`](../../cli/commands.md#routerly-clients) for the full command
reference, including `inspect` (check current status) and `doctor` (check
service reachability).

## Non-interactive tasks

Run a task on a repo without the TUI:

```bash
codex exec --json -C <repo> "<prompt>"
```

`--json` prints one JSON event per line (commands, file changes, final
message). Add `--output-last-message <file>` to save only the final reply.

In the router's usage report (dashboard **Usage**, or
`routerly report usage`) one agent run shows up as many calls, not one:
each Codex turn is a completion call on the model the router picked, and
if the router uses a routing policy that embeds the prompt, each turn also
adds a routing call. Cached input tokens are counted separately. Expect
more calls than the number of commands Codex ran.

## Sandbox limits

With the default `workspace-write` sandbox, Codex mounts `.git` read-only.
Edits to files work, but `git commit` fails with `Read-only file system`
(git exits with code 128).

To let Codex commit, either approve the command when Codex asks
(interactive mode), or, for a trusted repo only, disable the sandbox:

```bash
codex exec --json -C <repo> --dangerously-bypass-approvals-and-sandbox "<prompt>"
```

This flag removes all sandbox and approval protection. Use it only in a
throwaway or otherwise isolated checkout. The alternative is to let Codex
edit the files and run `git commit` yourself afterwards.
