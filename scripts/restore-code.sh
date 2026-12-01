#!/usr/bin/env bash
# Restore a backup made by backup-code.sh. ROUT-603.
# Usage: restore-code.sh <archive.tgz> <empty-dest-dir>   extract into an EMPTY folder (never overwrites), then relink
#        restore-code.sh --relink <dir>                   relink the worktrees under <dir> (after moving the folders)
# Relink: the backup keeps only the .git pointer and the uncommitted files of each worktree under worktrees/ and
# work/. Relink points each worktree at the code/, repo2/ or components/<repo>/ found in <dir> (both directions: the worktree's .git
# file and the repo's worktrees/<name>/gitdir) and rewrites from the index the tracked files that are missing.
# It never touches the live repos the pointers referred to before.
set -euo pipefail
relink() {
  local dir wt gd name main admin n=0 skip=0
  dir="$(cd "$1" && pwd)"
  for wt in "$dir"/worktrees/*/ "$dir"/work/*/; do
    wt="${wt%/}"; [ -f "$wt/.git" ] || continue
    gd="$(sed -n 's/^gitdir: //p' "$wt/.git")"
    case "$gd" in */.git/worktrees/*) ;; *) echo "skip $wt: not a linked worktree" >&2; skip=$((skip + 1)); continue ;; esac
    name="${gd##*/.git/worktrees/}"; main="$(basename "${gd%/.git/worktrees/*}")"
    admin="$dir/$main/.git/worktrees/$name"; [ -d "$admin" ] || admin="$dir/components/$main/.git/worktrees/$name"
    [ -d "$admin" ] || { echo "skip $wt: $main has no worktree '$name' (removed before the backup)" >&2; skip=$((skip + 1)); continue; }
    printf 'gitdir: %s\n' "$admin" > "$wt/.git"
    printf '%s\n' "$wt/.git" > "$admin/gitdir"
    git -C "$wt" ls-files -d -z | xargs -0 -r git -C "$wt" checkout --
    n=$((n + 1))
  done
  echo "relinked $n worktrees in $dir ($skip skipped)"
}
if [ "${1:-}" = "--relink" ]; then
  [ $# -eq 2 ] && [ -d "$2" ] || { echo "usage: $0 --relink <dir>" >&2; exit 2; }
  relink "$2"; exit 0
fi
[ $# -eq 2 ] || { echo "usage: $0 <archive.tgz> <dest-dir> | --relink <dir>" >&2; exit 2; }
[ -f "$1" ] || { echo "archive not found: $1" >&2; exit 1; }
mkdir -p "$2"
[ -z "$(ls -A "$2")" ] || { echo "refusing: $2 is not empty" >&2; exit 1; }
tar xzf "$1" -C "$2"
relink "$2"
echo "restored into $2 (code/, repo2/, components/, worktrees/, work/). To put it back: move those folders to /opt/routerly, run '$0 --relink /opt/routerly', then 'npm ci' where node_modules is needed"
