#!/usr/bin/env bash
# The only way factory agents may push. Pushes a factory job branch to origin.
#   usage: bash factory/push.sh factory/<job-id> [worktree-dir]
# Refuses anything that is not a factory/NNN-slug branch, refuses if the
# worktree is on a different branch, and never force-pushes (no '+' refspec,
# no --force), so a non-fast-forward push fails instead of rewriting history.
set -euo pipefail

branch="${1:?usage: factory/push.sh factory/<job-id> [worktree-dir]}"
dir="${2:-.}"

if [[ ! "$branch" =~ ^factory/[0-9]{3}-[a-z0-9-]+$ ]]; then
  echo "refusing: '$branch' is not a factory/<NNN-slug> branch" >&2
  exit 1
fi

current="$(git -C "$dir" rev-parse --abbrev-ref HEAD)"
if [[ "$current" != "$branch" ]]; then
  echo "refusing: '$dir' is on '$current', not '$branch'" >&2
  exit 1
fi

git -C "$dir" push --set-upstream origin "refs/heads/$branch:refs/heads/$branch"
