# Changelog

All notable changes to Routerly are documented in this file. Format:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

Every feature or bug fix lands an entry under **[Unreleased]** as part of
the change itself — never reconstructed after the fact. See
`CLAUDE.md`'s Changelog section.

---

## [Unreleased]

### Added
- **Configuration export and import in the dashboard** (ROUT-1311, part of ROUT-1025): Settings has an **Export and import** tab, shown with `config:export` or `config:import` (admin and operator, not the read-only role). The export downloads the chosen sections as a file; the token and credential switches need `config:secrets` (admin) and a passphrase. The import has its own page with a preview of what would be created, what differs, what is unchanged and what conflicts, a keep or replace choice per different element, and the outcome of the apply, including a rollback. Texts in all languages, and every exported field now has a label in the change tables. A conflict detail of the preview also carries `ref` (`section`, `id`) when the reason is another element. No new endpoint or permission. In the preview and in the audit log, the elements of a list that have no name (usage limits, price tiers) are now written with their values instead of **Changed**. See `docs/dashboard/settings.md#transfer-tab`.
- **Spend limits per user and per model, engine** (ROUT-1360, part of ROUT-1348): records in `config/spend-limits.json` cap a user, a user on a model, either of them inside a spend group, or a model inside a group; every applicable limit must have budget left, on completion, routing and decision-model calls. None exists by default and nothing changes without one. No management surface yet.
- **Prepaid balance and ChatGPT account quota** (ROUT-1366, part of ROUT-1349): with `quota.provider.enabled`, DeepSeek, OpenRouter (cap of the key), Moonshot and SiliconFlow connections report the money left (`balance` window, `limitDerived` when the ceiling is derived) and `openai-oauth` the 5-hour and weekly windows of the account. A `cost` limit with `providerWindow: "balance"` stops the model when the balance is at or under its value in USD; an unknown balance never stops it. The key goes only to the provider's official host. Readers are verified against recorded answers, not with real accounts (`docs/reference/quota-sources.md`).
