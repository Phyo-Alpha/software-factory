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

```
/factory <feature>               new job through the loop
/factory next                    first unchecked item in factory/backlog.md
/factory approve <job-id>        merge a needs-human job
/factory rework <job-id> <note>  send a job back with your feedback
/factory status                  table of jobs
```

## Layout

```
.claude/skills/factory/SKILL.md   orchestrator (only writer of board.json)
.claude/agents/*.md               7 agents, each writes exactly one file
.claude/settings.json             permissions (push denied) + GateGuard tuning
factory/checks.sh                 deterministic gate: lint + tests
factory/config.json               maxReworkRounds, maxGateRetries
factory/backlog.md                queue for /factory next
factory/dashboard.html + serve.mjs  live board (zero deps, read-only, loopback only)
factory/jobs/<id>/                spec.md, build.md, round-N/{checks,review-*}.md, decision.md
.worktrees/<id>/                  one git worktree per job (git-ignored)
AGENTS.md                         stack, commands and conventions every agent reads first
docs/PLAN.md                      design and the v2/v3 roadmap
```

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
