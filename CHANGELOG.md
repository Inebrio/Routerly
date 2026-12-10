# Changelog

All notable changes to Routerly are documented in this file. Format:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Every feature or bug fix lands an entry under **[Unreleased]** as part of
the change itself — never reconstructed after the fact. See
`CLAUDE.md`'s Changelog section.

---

## [Unreleased]

### Added
- **Spend limits per user and per model, engine** (ROUT-1360, part of ROUT-1348): records in `config/spend-limits.json` cap a user, a user on a model, either of them inside a spend group, or a model inside a group; every applicable limit must have budget left, on completion, routing and decision-model calls. None exists by default and nothing changes without one. No management surface yet.
- **Prepaid balance and ChatGPT account quota** (ROUT-1366, part of ROUT-1349): with `quota.provider.enabled`, DeepSeek, OpenRouter (cap of the key), Moonshot and SiliconFlow connections report the money left (`balance` window, `limitDerived` when the ceiling is derived) and `openai-oauth` the 5-hour and weekly windows of the account. A `cost` limit with `providerWindow: "balance"` stops the model when the balance is at or under its value in USD; an unknown balance never stops it. The key goes only to the provider's official host. Readers are verified against recorded answers, not with real accounts (`docs/reference/quota-sources.md`).
