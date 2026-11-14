---
title: Installer testing and code backup
---

# Installer testing and code backup

## Test the installer only in a sandbox

Never run install or uninstall tests against the real machine. Use an isolated folder:

```bash
node scripts/install.mjs --yes --scope user --sandbox /tmp/rt-sandbox --source-dir <clean-source> --no-service --no-dashboard --public-url http://localhost:3000
```

`--sandbox <dir>` (or `ROUTERLY_INSTALL_SANDBOX`) moves home, app, data and bin under `<dir>`, and disables daemon, linger, telemetry and sudo. Only `--scope user` is allowed. The sandbox must be absolute, empty (or created by a previous sandbox run) and must not be, or contain, a real location (`/`, `/opt/routerly`, `/var/lib/routerly`, `/usr/local`, your home).

Without `--sandbox` the installer exits with an error when `ROUTERLY_INSTALL_TEST=1`, `VITEST` or `NODE_ENV=test` is set, so a test runner can never reach the real folders (no opt-in needed). `test/docker-test.sh` runs inside throwaway containers and is the other safe way.

Independently of the sandbox, the installer refuses to copy into a folder that is not empty and is not a Routerly install (or that holds a `.git`). Uninstall removes only files listed in `.routerly-manifest`; the service data folder (accounts, settings, history) is removed only after its own confirmation.

## Local backup of the working-code folder

`scripts/backup-code.sh [dest]` writes `code-<UTC>.tgz` to `/opt/routerly/backup/code`, outside the repository. It holds `code` and `repo2` whole (their `.git` has every commit, also unpushed ones of the worktrees) and, for each worktree in `worktrees/` and `work/`, the `.git` pointer plus modified and untracked files. `node_modules` and `dist` are left out. The archive is read back before it is kept; the latest `$KEEP` (default 28 = 7 days) are retained.

Install on the dev-box (versioned in the repo, so it is reproducible):

```bash
install -m 755 scripts/backup-code.sh /usr/local/bin/routerly-code-backup
install -m 644 scripts/routerly-code-backup.cron /etc/cron.d/routerly-code-backup
```

The job runs every 6 hours (log `/opt/routerly/logs/code-backup.log`); a daily check runs `routerly-code-backup --check` and logs an error to syslog when the newest backup is older than 24 hours (`MAX_AGE_H`). Check by hand: `routerly-code-backup --check` or `ls -lt /opt/routerly/backup/code | head -3`.

## Restore

```bash
scripts/restore-code.sh /opt/routerly/backup/code/code-<stamp>.tgz /tmp/restore-test
```

The destination must be empty; nothing is overwritten. To restore for real, extract into an empty folder, move `code`, `repo2`, `worktrees` and `work` to `/opt/routerly`, then run `git -C /opt/routerly/code worktree repair` and `git -C /opt/routerly/repo2 worktree repair` and `npm ci` in the folders that need `node_modules`.
