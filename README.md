# Software Factory (Claude Code + ECC)

Label a GitHub issue `factory` and type `/factory run`, or type `/factory <feature>`
to work without GitHub. Agents check the request, research it when needed, write a
spec and build it test-first on its own branch. The work then has to pass a
deterministic checks gate and up to four parallel reviews. An approver merges it to the
base branch or hands it to you. Watch it all live.

Based on zazencodes' [software-factory-claude-code](https://github.com/zazencodes/zazencodes-season-3/tree/main/src/software-factory-claude-code).
Every agent here has **ECC skills preloaded**, so the reviewers apply ECC's
security, accessibility, design and coding-standards playbooks.

![dashboard](docs/dashboard.png)

## The loop

```
issue ─► intake ─► researcher ─► spec-writer ─► builder ─► checks gate ─FAIL─► builder
           │       (only when                     ▲            │ PASS
           │        intake asks)                  │   security · code · ux · ui  (parallel)
           │                                      │            │ WAIT FOR ALL
           ├ NEEDS-INFO ─► author                 └─ CHANGES ──┤ (max 2 reworks)
           └ REJECT                                            │ all PASS
                                                            approver
                                                               ├ APPROVE ──► PR, CI, merge
                                                               └ ESCALATE ─► needs-human
```

- **Local jobs** (`/factory <feature>`, `/factory next`) start at the spec-writer: no
  intake, no research and no PR.
- **UX and UI reviews** are skipped when the diff is server-only. UX still runs when text
  or numbers that users see change. Security and code reviews always run.
- **Epics** go through the planner first. It splits the epic into sub-issues, with the
  researcher's help if it asks for it, and you approve the plan.

| Agent | Model | ECC skills preloaded | Job |
|-------|-------|----------------------|-----|
| intake | sonnet | product-lens | Accepts, questions or rejects an issue. Sets its risk, and whether it needs research or a formal model |
| researcher | sonnet | deep-research, market-research, search-first | Finds prior art on the web and writes a cited `research.md`. The only agent with web tools; at most once per job |
| planner | opus | blueprint, product-lens | Splits an epic into ordered sub-tasks |
| spec-writer | opus | product-lens | Writes testable acceptance criteria |
| builder | opus | tdd-workflow, coding-standards, verification-loop | Builds it test-first in its own worktree |
| reviewer-security | opus | security-review | Security |
| reviewer-code | sonnet | coding-standards | Correctness, tests, maintainability |
| reviewer-ux | sonnet | accessibility (WCAG 2.2 AA) | Usability and accessibility |
| reviewer-ui | sonnet | frontend-design-direction, make-interfaces-feel-better | Visual design |
| approver | opus | verification-loop | Approves the merge or escalates to you |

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

| Command | What it does |
|---------|--------------|
| `/factory propose <idea>` or `/grill <idea>` | Interviews you, then files an issue, an epic or a `factory:self` issue. May use the researcher |
| `/factory run` | Builds ready issues, at most 10 per run and 2 at a time |
| `/factory run <n>` | Builds one issue |
| `/factory fix <n>` or `fix <text>` | Small change to an existing feature: no intake, spec or reviews, but the checks gate and CI still run |
| `/factory plan <epic#>` | Planner writes `factory/epics/<n>/plan.md` for you to review |
| `/factory plan approve <epic#>` | Files the plan as sub-issues with blocked-by links |
| `/factory <feature>` | Local job: no issue and no PR, merged locally |
| `/factory next` | Local job from the first unchecked item in `factory/backlog.md` |
| `/factory approve <job-id>` | Merges a job that waits for you. For an epic, use `<NNN>-epic-<n>` |
| `/factory rework <job-id> <note>` | Sends a job back to the builder with your feedback |
| `/factory status` | Jobs, ready issues and open follow-ups |

**Pull requests.** A single issue gets its PR once the reviews pass and the approver has
decided. On APPROVE the factory syncs the base branch, waits for CI on that exact commit
and merges. On ESCALATE the PR waits for you.

**Epics.** All tasks of an epic share one branch and one PR, which stays a draft until
the last task is in. A task can start once the tasks that block it are in that branch. If
any task escalated, you get that one PR with all the reasons.

**Labels**

| Label | Meaning |
|-------|---------|
| `factory` | In the queue |
| `factory:epic` | An epic, for `/factory plan` |
| `factory:self` | Changes the factory itself. A human always merges it |
| `factory:in-progress` | Being built |
| `factory:needs-info` | Waits for the author. Remove it after answering, to queue the issue again |
| `factory:needs-human` | Waits for your decision |

## Layout

```
.claude/skills/factory/SKILL.md   orchestrator: runs the loop and spawns the agents
.claude/skills/grill/SKILL.md     interview that turns an idea into an issue
.claude/agents/*.md               10 agents (see the table above)
.claude/settings.json             permissions (raw push denied), write guards, GateGuard tuning
.github/workflows/checks.yml      CI: same gate on every PR and on pushes to main
factory/checks.sh                 deterministic gate: lint, model check, tests
factory/push.sh                   the only way agents push (factory/* branches, never force)
factory/job.mjs                   job steps: start, board, chips, gate, land, follow-ups (locked, time-capped)
factory/job-land.mjs              start and land: standalone jobs, and one branch and PR per epic
factory/job-run.mjs               bounded command runner and the shared locks
factory/formal.sh                 Quint model check for specs/*.qnt (skipped when there are none)
factory/hooks/                    write guards for the researcher and builder, optional activity log
factory/followups.md              non-blocking review follow-ups, collected per job (git-ignored)
factory/epic.mjs                  checks a plan, files it as sub-issues, puts the epic on the board
factory/pr.mjs                    draft PR "Closes #n", ready, merge-after-CI
factory/tracker/                  tracker adapter: index.mjs (interface + CLI), github.mjs
factory/config.mjs                reads and checks the repo settings in config.json
factory/config.json               baseBranch, ciWorkflow, lockName, tracker, limits, prices
factory/backlog.md                queue for /factory next
factory/dashboard.html, dashboard-epics.mjs, serve.mjs, world/
                                  live board and village view (zero deps, read-only, loopback only)
factory/board.json                state of every job and epic (git-ignored)
factory/jobs/<id>/                issue.md, intake.md, research.md, spec.md, build.md,
                                  round-N/{checks,review-*}.md, decision.md (git-ignored)
factory/epics/<n>/                epic.md, research.md, plan.md, filed.json (git-ignored)
factory/proposals/                drafts from propose and /grill (git-ignored)
.worktrees/<id>/                  one git worktree per job (git-ignored)
AGENTS.md                         stack, commands and conventions every agent reads first
src/, public/, test/              the demo Notes app, and the tests of the app and the factory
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
- **Localhost:** servers and tests bind IPv6 `::1`, because IPv4 loopback is blocked on the VPS
  this was built on. Set `HOST`, `TEST_HOST` or `FACTORY_HOST` to change it.
- **Cost:** an issue job without rework is 6 to 9 agent runs: intake, spec-writer, builder,
  2 to 4 reviewers and approver, plus the researcher when needed. Each rework adds a
  builder turn and another set of reviews, at most twice. Reviewers only run after the
  checks pass. A fix job uses no agents.
