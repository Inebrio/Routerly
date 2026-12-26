---
title: Installer testing and code backup
---

# Installer testing and code backup

## Test the installer only in a sandbox

Never run install or uninstall tests against the real machine. Use an isolated folder:

```bash
node scripts/install.mjs --yes --scope user --sandbox /tmp/rt-sandbox --source-dir <clean-source> --no-service --no-dashboard --public-url http://localhost:3000
```

`--sandbox <dir>` (or `ROUTERLY_INSTALL_SANDBOX`) moves home, app, data and bin under `<dir>`, and disables daemon, linger, sudo and the sending of telemetry pings (by the installer, and by any service whose data folder is inside `<dir>`). Only `--scope user` is allowed. The sandbox must be absolute, empty (or created by a previous sandbox run) and must not be, or contain, a real location (`/`, `/opt/routerly`, `/var/lib/routerly`, `/usr/local`, your home).

The question about anonymous metrics is asked in the sandbox too, so the consent saved in `settings.json` can be tried. It needs a terminal and a run without `--yes` and with `CI` unset; `script` provides the terminal:

```bash
env -u CI script -qfec "node scripts/install.mjs --scope user --sandbox /tmp/rt-sandbox --source-dir <clean-source> --no-dashboard --public-url http://localhost:3000" /dev/null
```

No daemon is installed in a sandbox. Start its service by hand, with `ROUTERLY_HOME` set so that it does not use your real data folder (the installer prints this command):

```bash
ROUTERLY_HOME=/tmp/rt-sandbox/home/.routerly node /tmp/rt-sandbox/home/.routerly/app/packages/service/dist/index.js
```

Without `--sandbox` the installer exits with an error when `ROUTERLY_INSTALL_TEST=1`, `VITEST` or `NODE_ENV=test` is set, so a test runner can never reach the real folders (no opt-in needed). `test/docker-test.sh` runs inside throwaway containers and is the other safe way.

Independently of the sandbox, the installer refuses to copy into a folder that is not empty and is not a Routerly install (or that holds a `.git`). Uninstall removes only files listed in `.routerly-manifest`; the service data folder (accounts, settings, history) is removed only after its own confirmation.

## Local backup of the working-code folder

`scripts/backup-code.sh [dest]` writes `code-<UTC>.tgz` to `/opt/routerly/backup/code`, outside the repository. It holds `code`, `repo2` and `components/*` whole (their `.git` has every commit, also unpushed ones of the worktrees) and, for each worktree in `worktrees/` and `work/`, the `.git` pointer plus modified and untracked files. `node_modules` and `dist` are left out. The archive is read back before it is kept; the latest `$KEEP` (default 28 = 7 days) are retained.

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

The destination must be empty; nothing is overwritten. The archive keeps only the `.git` pointer and the uncommitted files of each worktree, so after extracting the script relinks every worktree under `worktrees/` and `work/`: it points the worktree at the restored `code`, `repo2` or `components/<repo>` (the worktree's `.git` file and the repo's `worktrees/<name>/gitdir`) and writes back from the index the tracked files that are missing. Uncommitted edits from the backup are kept. The live repos are not touched. The output ends with `relinked N worktrees (M skipped)`; a worktree is skipped when its repo no longer listed it at backup time (a stale folder).

Check the result: `git -C /tmp/restore-test/work/<item> status` shows the same changes as the live worktree had at backup time, and `git -C /tmp/restore-test/work/<item> rev-parse --git-common-dir` points inside `/tmp/restore-test`.

To restore for real:

1. Extract into an empty folder with the command above.
2. Move `code`, `repo2`, `components`, `worktrees` and `work` to `/opt/routerly`.
3. Run `scripts/restore-code.sh --relink /opt/routerly`, so the worktrees point at `/opt/routerly` again.
4. Run `npm ci` in the folders that need `node_modules`.
