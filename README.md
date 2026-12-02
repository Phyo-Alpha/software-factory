# Software Factory (Claude Code + ECC)

Type `/factory <feature>`. Agents write a spec, build it test-first on its own
branch, pass a deterministic checks gate, get four parallel reviews, and an
approver either merges to `main` or hands the job to you. Watch it all live.

Based on zazencodes' [software-factory-claude-code](https://github.com/zazencodes/zazencodes-season-3/tree/main/src/software-factory-claude-code).
Every agent here has **ECC skills preloaded**, so the reviewers apply ECC's
security, accessibility, design and coding-standards playbooks.

![dashboard](docs/dashboard.png)

## The loop

```
feature → spec-writer → builder ─► checks.sh ─FAIL─► builder
                           ▲           │ PASS
                           │   security · ux · ui · code  (parallel)
                           │           │ WAIT FOR ALL
                           └── CHANGES (max 2 reworks)
                                       │ all PASS
                                    approver ─ APPROVE ─► merge (re-checked) ─► main
                                             └ ESCALATE ─► needs-human
```

| Agent | Model | ECC skills preloaded |
|-------|-------|----------------------|
| spec-writer | opus | product-lens |
| builder | opus | tdd-workflow, coding-standards, verification-loop |
| reviewer-security | opus | security-review |
| reviewer-ux | sonnet | accessibility (WCAG 2.2 AA) |
| reviewer-ui | sonnet | frontend-design-direction, make-interfaces-feel-better |
| reviewer-code | sonnet | coding-standards |
| approver | opus | verification-loop |

## Quick start

Requires Claude Code with the ECC plugin (`ecc@ecc`), Node ≥ 20, git and bash (Git Bash on Windows).

```bash
cd software-factory
npm run check                 # gate must pass on main
npm run factory:dashboard     # → http://[::1]:8000  (IPv6 loopback; FACTORY_HOST=127.0.0.1 to change)
claude                        # in another terminal
> /factory next               # or: /factory Let users pin a note
```

## Commands

**Propose (grill).** Not sure what you want yet? `/grill <idea>` (or
`/factory propose <idea>`) interviews you in short multiple-choice rounds:
problem, edge cases, constraints, size. It then files a ready-to-build issue
(`factory`), an epic (`factory:epic`, then `/factory plan`), or a `factory:self`
issue. It also triggers by itself when you describe a new feature in this repo.

**Issue mode (v2).** Label GitHub issues `factory` and the factory builds them
as PRs that close the issue:
```
/factory run                     work through ready issues (labelled, open, no open blockers)
/factory run <n>                 one issue now
/factory plan <epic#>            planner breaks an epic into sub-tasks (writes factory/epics/<n>/plan.md)
/factory plan approve <epic#>    file them as sub-issues with blocked-by links
```
An issue goes through intake (ACCEPT / NEEDS-INFO / REJECT), then spec, build,
checks, reviews and approver. The result is a draft PR, then a merge after CI,
or `factory:needs-human`. Blocked sub-issues are never picked up, so a merge
unblocks the next step automatically.

**Local mode (v1)** still works without GitHub:
```
/factory <feature>               new job through the loop
/factory next                    first unchecked item in factory/backlog.md
/factory approve <job-id>        merge a needs-human job (PR or local)
/factory rework <job-id> <note>  send a job back with your feedback
/factory status                  table of jobs + ready issues
```

**Labels:** `factory` (queue), `factory:in-progress`, `factory:needs-info` (remove
it after answering to re-queue), `factory:needs-human`.

## Layout

```
.claude/skills/factory/SKILL.md   orchestrator (only writer of board.json)
.claude/agents/*.md               9 agents (intake, planner, spec-writer, builder, 4 reviewers, approver)
.claude/settings.json             permissions (raw push denied) + GateGuard tuning
.github/workflows/checks.yml      CI: same gate on every PR
factory/checks.sh                 deterministic gate: lint + tests
factory/push.sh                   the only way agents push (factory/* branches, never force)
factory/pr.mjs                    draft PR "Closes #n", ready, merge-after-CI
factory/tracker/                  tracker adapter: index.mjs (interface + CLI), github.mjs
factory/config.json               tracker, maxReworkRounds, maxGateRetries, maxJobsPerRun
factory/backlog.md                queue for /factory next
factory/dashboard.html + serve.mjs  live board (zero deps, read-only, loopback only)
factory/jobs/<id>/                issue.md, intake.md, spec.md, build.md, round-N/{checks,review-*}.md, decision.md
factory/epics/<n>/                epic.md, plan.md, filed.json (git-ignored)
.worktrees/<id>/                  one git worktree per job (git-ignored)
AGENTS.md                         stack, commands and conventions every agent reads first
docs/PLAN.md                      design and the v2/v3 roadmap
```

## Activity hook (optional)

`factory/hooks/activity.mjs` is an optional Claude Code hook that appends one
redacted JSON line per tool call or subagent start/stop to `factory/activity.jsonl`
(git-ignored, rotated to `factory/activity.jsonl.1` at 1 MiB). It runs async, never
talks to the model and always exits 0. The dashboard works without the hook; it is
not registered in `.claude/settings.json`. To turn it on for your machine, add this
to `.claude/settings.local.json`:

```json
{
  "hooks": {
    "PreToolUse": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\"", "async": true }] }],
    "PostToolUse": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\"", "async": true }] }],
    "PostToolUseFailure": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\"", "async": true }] }],
    "SubagentStart": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\"", "async": true }] }],
    "SubagentStop": [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\"", "async": true }] }]
  }
}
```

Only the main session and the factory agents are logged; other subagents are skipped.
On a factory agent's SubagentStop it also logs one `cost` line per model (tokens and
`usd`), counted from that agent's transcript and priced from `prices` in `factory/config.json`.

- **Logged:** `ts`, `agent_type`, `agent_id`, `event`, `tool`, `target`, `ok`. `target`
  is a repo-relative path (file tools, Glob/Grep), the first word of a Bash command,
  or a WebFetch hostname; otherwise `null`.
- **Never logged:** file contents or edit strings, full commands, URL paths or query
  strings, Glob/Grep patterns, prompts, search queries, tool output, or transcripts.

## Use it in another repo

1. Copy `.claude/`, `factory/` and `AGENTS.md`. Add the `.gitignore` lines.
2. Rewrite `AGENTS.md` and `factory/checks.sh` for that repo's real setup, lint, typecheck, test and build commands.
3. Swap ECC skills per stack in `.claude/agents/*.md`, e.g. `ecc:react-patterns`,
   `ecc:django-security`, `ecc:postgres-patterns`.
4. Commit on `main`, then run `/factory`.

## Notes

- **GateGuard:** project settings turn off ECC's fact-forcing prompts for Edit/Write
  and routine Bash, so factory agents don't spend tokens restating facts. ECC's
  destructive-command checks stay on. Takes effect for sessions started in this folder.
- **Localhost:** servers and tests bind IPv6 `::1`, because IPv4 loopback is blocked on this VPS.
- **Cost:** a job is roughly 7–12 agent runs (3 opus + 4 reviewers per round).
  Reviewers only run after checks pass, and rework is capped at 2 rounds.
