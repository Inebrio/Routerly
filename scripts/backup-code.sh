#!/usr/bin/env bash
# Local backup of the working-code folders (outside the repository). ROUT-603.
# Saves `code`, `repo2` and `components/*` whole (their .git holds every commit, also the unpushed
# ones of the worktrees) and, from every worktree under worktrees/ and work/, only what git cannot rebuild:
# the .git pointer plus modified and untracked files. Checks the archive before keeping it.
# Usage: backup-code.sh [dest-dir]        make a backup
#        backup-code.sh --check [dest-dir] exit 1 when the newest backup is missing or older than MAX_AGE_H
# env: CODE_ROOT (default /opt/routerly), KEEP (default 28 = 7 days at one every 6 h), MAX_AGE_H (default 24)
set -euo pipefail
root="${CODE_ROOT:-/opt/routerly}"
check=0; [ "${1:-}" = "--check" ] && { check=1; shift; }
dest="${1:-$root/backup/code}"
keep="${KEEP:-28}"
if [ "$check" = 1 ]; then
  [ -n "$(find "$dest" -maxdepth 1 -name 'code-*.tgz' -mmin "-$(( ${MAX_AGE_H:-24} * 60 ))" 2>/dev/null | head -1)" ] \
    || { echo "no backup newer than ${MAX_AGE_H:-24} h in $dest" >&2; exit 1; }
  echo "ok: $(ls -1t "$dest"/code-*.tgz | head -1)"; exit 0
fi
mkdir -p "$dest"
out="$dest/code-$(date -u +%Y%m%dT%H%M%SZ).tgz"
list="$(mktemp)"; trap 'rm -f "$list" "$out.part"' EXIT
for top in code repo2 components; do [ -e "$root/$top" ] && echo "$top" >> "$list"; done
for wt in "$root"/worktrees/*/ "$root"/work/*/; do
  wt="${wt%/}"; [ -e "$wt/.git" ] || continue
  rel="${wt#"$root"/}"
  echo "$rel/.git" >> "$list"
  git -C "$wt" ls-files -m -o --exclude-standard -z 2>/dev/null | tr '\0' '\n' | sed "s#^#$rel/#" | while IFS= read -r f; do [ -e "$root/$f" ] && echo "$f"; done >> "$list" || true
done
# exit 1 = a file changed while being read (live folders): the archive is still valid
tar czf "$out.part" --ignore-failed-read --warning=no-file-changed --warning=no-file-removed -C "$root" \
  --exclude=node_modules --exclude=dist --exclude='*.tsbuildinfo' --exclude=.playwright-mcp \
  -T "$list" || [ $? -eq 1 ]
tar tzf "$out.part" > /dev/null || { echo "backup archive is corrupt, discarded" >&2; exit 1; }
mv "$out.part" "$out"
ls -1t "$dest"/code-*.tgz | tail -n +$((keep + 1)) | xargs -r rm -f
echo "$out"
