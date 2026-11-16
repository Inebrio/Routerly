---
title: Secret scanning
sidebar_position: 2
---

Routerly scans for committed secrets with [gitleaks](https://github.com/gitleaks/gitleaks) at three points. Findings are always redacted: the secret value is never printed, not even in CI logs.

| Where | What is scanned | Blocks |
|---|---|---|
| `pre-commit` hook | staged changes | the commit |
| `pre-push` hook | commits being pushed | the push |
| CI job `Secret scan` | commits of the PR, or of the push to `main`, `next`, `develop` | the merge, once the check is required on the branch |

The hooks need `gitleaks` on your `PATH` ([install](https://github.com/gitleaks/gitleaks#installing)). Without it they print a warning and skip: CI is the mandatory gate. Both hooks and CI run `scripts/secret-scan.sh`.

Rules live in `.gitleaks.toml` (gitleaks defaults plus an allowlist). Docs, tests and locale files may contain placeholder credentials, so only the generic heuristics (`generic-api-key`, `curl-auth-header`, `aws-access-token`) are relaxed there; vendor-specific rules stay active everywhere. To allow a real false positive, add the narrowest path or `# gitleaks:allow` on the line.

If a secret was committed: revoke it first, then rewrite history. Rewriting alone does not undo exposure.

## Forks and old clones

After the history rewrite that followed issue #140, any fork or clone created before it still holds the old history. Forks cannot be edited by the maintainers. Decision: the exposed credential was revoked, so the old history carries no live secret; no action is taken on third-party forks. Re-check the list when a new secret incident happens (`gh api repos/Inebrio/Routerly/forks --paginate --jq '.[].full_name'`).

Public forks known on 2026-11-16 (17):

| Fork | Created | Decision |
|---|---|---|
| `erratas/Routerly` | 2026-11-06 | No action: third-party, cannot be edited; credential revoked |
| `xiaoajinid-bot/Routerly` | 2026-10-25 | No action: third-party, cannot be edited; credential revoked |
| `skpassegna/Routerly` | 2026-10-05 | No action: third-party, cannot be edited; credential revoked |
| `cybergamerknight/Routerlyv2` | 2026-09-13 | No action: third-party, cannot be edited; credential revoked |
| `paperwave/Routerly` | 2026-09-10 | No action: third-party, cannot be edited; credential revoked |
| `umairbari/Routerly` | 2026-09-06 | No action: third-party, cannot be edited; credential revoked |
| `benjackr/Routerly` | 2026-07-20 | No action: third-party, cannot be edited; credential revoked |
| `droid-mohit/Routerly` | 2026-07-15 | No action: third-party, cannot be edited; credential revoked |
| `Tenujir/Routerly` | 2026-07-11 | No action: third-party, cannot be edited; credential revoked |
| `AmSach/Routerly` | 2026-06-28 | No action: third-party, cannot be edited; credential revoked |
| `homgorn/Routerly-LLM-gateway` | 2026-06-07 | No action: third-party, cannot be edited; credential revoked |
| `aman02deep/Routerly` | 2026-05-31 | No action: third-party, cannot be edited; credential revoked |
| `ByartMyars/Routerly` | 2026-05-08 | No action: third-party, cannot be edited; credential revoked |
| `lguddeti/Routerly` | 2026-04-04 | No action: third-party, cannot be edited; credential revoked |
| `Beau-Button-LLC/Routerly` | 2026-03-28 | No action: third-party, cannot be edited; credential revoked |
| `DavidAlphaFox/Routerly` | 2026-03-25 | No action: third-party, cannot be edited; credential revoked |
| `calsaviour/Routerly` | 2026-03-24 | No action: third-party, cannot be edited; credential revoked |

Maintainer clones (dev machines, build and test boxes, CI caches) are not forks: each one is re-cloned from the rewritten history, never merged or force-pushed back, so the old commits cannot return to the repository.

## Gitleaks version

CI pins gitleaks `8.30.1` with a checksum (`.github/workflows/ci.yml`, step "Install gitleaks"). Use `8.30.1` or newer locally: the scripts use `gitleaks git`, which older releases (before 8.19) do not have. After a force-push the CI scans only the last commit and prints a notice instead of failing.
