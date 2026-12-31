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
                           │   security · ux · ui · code  (parallel; ux and ui
                           │           │                 skipped on server-only diffs)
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

## Install from scratch

### 1. Install the tools

You need Linux (or WSL on Windows), because the job tools use `flock` and `timeout`.

| Tool | Check | Get it |
|------|-------|--------|
| git, bash, flock, timeout | `flock --version` | Part of most Linux distributions |
| Node.js 20.11 or later | `node --version` | https://nodejs.org |
| GitHub CLI | `gh --version` | https://cli.github.com |
| Claude Code | `claude --version` | https://claude.com/claude-code |

Then sign in and add the plugins:

```bash
gh auth login                 # an account that can write to your repo
claude plugin marketplace add https://github.com/affaan-m/ECC.git
claude plugin install ecc@ecc # required: the agents preload its skills
claude plugin install mattpocock-skills@claude-plugins-official   # optional: interview for /factory propose
```

### 2. Try the demo

This repo holds a small Notes app for the factory to work on. Use your own copy, so
that the factory can open issues and pull requests there. You need read access to this repo.

```bash
git clone https://github.com/Phyo-Alpha/software-factory.git
cd software-factory
npm run check                 # must end with CHECKS OK; there is nothing to npm install
gh repo create my-factory-demo --private --source . --remote mine --push
git remote rename origin upstream && git remote rename mine origin
gh repo set-default "$(gh repo view my-factory-demo --json nameWithOwner --jq .nameWithOwner)"
```

Create the labels (step 4), then go to step 5.

### 3. Or add it to your own repo

Run this in the root of your repo, on its base branch. `cp -n` keeps files you already
have, so merge those by hand: above all `.claude/settings.json` and `AGENTS.md`.

```bash
SF=/path/to/software-factory  # a fresh clone
mkdir -p .claude .github/workflows
cp -rn "$SF/.claude/." .claude/
cp -rn "$SF/factory" .
cp -n "$SF/AGENTS.md" .
cp -n "$SF/.github/workflows/checks.yml" .github/workflows/
cat "$SF/.gitignore" >> .gitignore
```

Now make it fit your repo:

1. `AGENTS.md`: your stack, commands, conventions and UI paths. Every agent reads it first.
   If you have a `CLAUDE.md`, add the line `@AGENTS.md` to it.
2. `factory/checks.sh`: your lint, typecheck and test commands. It must exit non-zero on failure.
   Keep the `formal.sh` line; it does nothing until you add models to `specs/`.
3. `factory/config.json`:
   - `baseBranch`: jobs start from it and merge into it, for example `main` or `dev`.
     If a push to `main` deploys your app, use another branch.
   - `ciWorkflow`: the workflow file that must pass before a merge. It must run on `pull_request`.
   - `lockName`: a name of its own for each repo on the machine. Put the same name in the
     `flock` commands in `.claude/skills/factory/SKILL.md`.
4. `.github/workflows/checks.yml`: install what `checks.sh` needs. If `baseBranch` is not
   `main`, change the branch under `push` too.
5. `.claude/settings.json`: allow your test and lint commands in place of the `npm` ones.
6. Optional: change the ECC skills in `.claude/agents/*.md` to match your stack, e.g.
   `ecc:react-patterns`, `ecc:django-security` or `ecc:postgres-patterns`.

Run `bash factory/checks.sh`, then commit and push to the base branch.

### 4. Create the labels

Run once per GitHub repo:

```bash
gh label create "factory" --color 1f6feb --description "Queue this issue for the software factory" --force
gh label create "factory:epic" --color 6e40c9 --description "Epic: break down with /factory plan" --force
gh label create "factory:self" --color 8957e5 --description "Changes the factory itself; a human always merges" --force
gh label create "factory:in-progress" --color 58a6ff --description "Factory is working on it" --force
gh label create "factory:needs-info" --color d29922 --description "Intake needs more detail from the author" --force
gh label create "factory:needs-human" --color f85149 --description "A human must decide" --force
```

### 5. Run it

```bash
node factory/serve.mjs        # dashboard: http://[::1]:8000 (FACTORY_HOST=127.0.0.1 to change)
claude                        # in another terminal, in the repo root
> /factory propose Let users pin a note     # interview, then files an issue
> /factory run                              # builds the queue
```

Start with one small issue. The main checkout must be clean and on the base branch, and
not ahead of `origin`.

Claude Code asks before it runs a command that is not in `.claude/settings.json`. The job
tool is not on that list, because `land` can merge a pull request without asking. To let
runs go on while you are away, add these to `permissions.allow` yourself:

```json
"Bash(node factory/job.mjs *)",
"Bash(flock /tmp/software-factory-checks.lock bash factory/checks.sh*)"
```

### If something fails

| Message | Do |
|---------|----|
| `the working tree is not clean` or `the main checkout is on '…'` | Commit or stash, then switch to the base branch |
| `CI did not start for …` | Check that `ciWorkflow` names a workflow that runs on `pull_request`, and that Actions are on |
| `lock wait exceeded 600 s` | Another job or checks run holds the lock. Wait for it, then run the same command again |
| An agent reports a missing `ecc:` skill | Install the plugin from step 1 and restart Claude Code |

## Commands

**Fix.** `/factory fix <n>` (or `fix <text>`) makes a small change to an existing
feature in one step: no spec and no reviewers, but the checks gate and CI still run.

**Epics.** All tasks of an epic land in one branch with one pull request, which merges
when the last task is in. If any task escalated, you get that one PR with all reasons.
`/factory approve <NNN>-epic-<n>` merges it.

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
factory/job.mjs                   job steps: start, board, chips, gate, land, follow-ups (locked, time-capped)
factory/job-land.mjs              start and land: standalone jobs, and one branch and PR per epic
factory/job-run.mjs               bounded command runner and the shared locks
factory/formal.sh                 Quint model check for specs/*.qnt (skipped when there are none)
factory/hooks/                    write guards for the researcher and builder, optional activity log
factory/followups.md              non-blocking review follow-ups, collected per job (git-ignored)
factory/pr.mjs                    draft PR "Closes #n", ready, merge-after-CI
factory/tracker/                  tracker adapter: index.mjs (interface + CLI), github.mjs
factory/config.json               baseBranch, ciWorkflow, lockName, tracker, limits, prices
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

## Notes

- **GateGuard:** project settings turn off ECC's fact-forcing prompts for Edit/Write
  and routine Bash, so factory agents don't spend tokens restating facts. ECC's
  destructive-command checks stay on. Takes effect for sessions started in this folder.
- **Localhost:** servers and tests bind IPv6 `::1`, because IPv4 loopback is blocked on this VPS.
- **Cost:** a job is roughly 7–12 agent runs (3 opus + 4 reviewers per round).
  Reviewers only run after checks pass, and rework is capped at 2 rounds.
