# Factory backlog

`/factory next` takes the first unchecked item, builds it, then ticks it.

- [x] Let users delete a note (button per note, DELETE /api/notes/:id, 404 for unknown id) → 001-delete-note
- [ ] Show an empty state when there are no notes yet
- [ ] Add a search box that filters notes by text, case-insensitive, client-side
- [ ] Rate-limit POST /api/notes to 10 requests per minute per IP with a 429 response

## Factory hardening (human-owned, not picked up by `/factory next`)

Plain bullets on purpose. The factory must not edit its own permissions or infra.

- **Permission argument injection.** Wildcard allow rules match any middle
  arguments, e.g. `git -C x -c core.sshCommand=<cmd> fetch` matches
  `Bash(git -C * fetch*)`, and `git fetch --upload-pack=<cmd>` matches `Bash(git fetch*)`.
  Same class: `git -C * diff*` / `log*` / `commit*` (e.g. `-c diff.external=`).
  Found by automated security review of commit 4783b78. Fix:
  1. Add `factory/sync.sh`: fixed-argument fetch and merge of `origin/main`,
     worktree path validated against `.worktrees/NNN-slug`.
  2. Allow only `Bash(bash factory/sync.sh *)`. Remove `git fetch*`,
     `git -C * fetch*`, `git -C * merge*`.
  3. Narrow the remaining `git -C *` rules to read-only commands, and deny
     `-c`, `--upload-pack`, `--exec`, `--ext-diff`, `--output`.
  4. Enable the Claude Code sandbox for factory runs (defence that doesn't depend on patterns).
