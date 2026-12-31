# Software Factory: Plan

Based on zazencodes' `software-factory-claude-code` BUILD_PROMPT (v1) and its
v2 follow-up. The factory runs on Claude Code skills, subagents and markdown
files. ECC (Everything Claude Code) supplies the expertise inside each agent.

## Design principles

1. **Files, not conversation.** Every agent reads its inputs from files and
   writes exactly one file. Any run can be inspected, replayed or resumed.
2. **One writer of state.** Only the orchestrator (`/factory`) writes
   `factory/board.json`.
3. **Deterministic gates before LLM judgement.** `factory/checks.sh` must pass
   before any reviewer spends tokens.
4. **ECC as the skill layer.** The factory's own agents own the contract
   (inputs, output file, verdict line). ECC skills are preloaded into them
   with the `skills:` frontmatter. ECC upgrades then improve the factory
   without touching the pipeline.
5. **Humans own merges that carry risk.** The approver escalates anything
   touching security, dependencies, config/deploy or data.

## Where ECC plugs in

| Agent              | Model  | Writes                        | Preloaded ECC skills                                              |
|--------------------|--------|-------------------------------|-------------------------------------------------------------------|
| intake             | sonnet | `intake.md`                   | `ecc:product-lens`                                                |
| researcher         | sonnet | `research.md`                 | `ecc:deep-research`, `ecc:market-research`, `ecc:search-first`    |
| planner            | opus   | `plan.md`                     | `ecc:blueprint`, `ecc:product-lens`                               |
| spec-writer        | opus   | `spec.md`                     | `ecc:product-lens`                                                |
| builder            | opus   | commits + `build.md`          | `ecc:tdd-workflow`, `ecc:coding-standards`, `ecc:verification-loop` |
| reviewer-security  | opus   | `round-N/review-security.md`  | `ecc:security-review`                                             |
| reviewer-ux        | sonnet | `round-N/review-ux.md`        | `ecc:accessibility`                                               |
| reviewer-ui        | sonnet | `round-N/review-ui.md`        | `ecc:frontend-design-direction`, `ecc:make-interfaces-feel-better` |
| reviewer-code      | sonnet | `round-N/review-code.md`      | `ecc:coding-standards`                                            |
| approver           | opus   | `decision.md`                 | `ecc:verification-loop`                                           |

Verified on 2026-12-01 (Claude Code 2.1.333): plugin-namespaced skills such as
`ecc:verification-loop` preload into project subagents through `skills:`.

Swap skills per stack. For example, add `ecc:react-patterns` to reviewer-code
in a React repo, `ecc:django-security` to reviewer-security in a Django repo,
or `ecc:postgres-patterns` when the repo has SQL.

## Roadmap

### v1: local loop (this repo, done)
- `/factory <feature>`, `/factory next`, `/factory approve`, `/factory rework`, `/factory status`
- spec → build → **checks gate** → 4 parallel reviewers → WAIT FOR ALL → approver
- Up to 2 rework rounds, using the same builder resumed with SendMessage
- One git worktree per job (`.worktrees/<job-id>`) on branch `factory/<job-id>`
- Merge to `main` re-runs checks on the merge result before committing
- Live dashboard (`npm run factory:dashboard` → http://[::1]:8000)

### v2 progress
- [x] Step 1: CI workflow, guarded `push.sh`, labels (PR #1)
- [x] Step 2: tracker adapter (`factory/tracker/`, GitHub implementation), intake and
      planner agents, epics as sub-issues with blocked-by links, draft PR → merge after CI.
      Linear can be swapped in later by adding `factory/tracker/linear.mjs`
- [ ] Step 3: per-job `job.json` + concurrency (`/factory run` N at a time) + resume
- [ ] Step 4: route reviewers by surface (from intake's `Surfaces:`)

### v2: issue-driven (original outline)
- **Intake agent:** reads GitHub issues labeled `factory` and returns
  ACCEPT, NEEDS-INFO or REJECT with a risk rating and the affected surfaces
- **Route step (script):** picks reviewers by surface. UI changes get ux+ui,
  backend-only changes skip them. Reviewers and models move into `factory/config.json`
- Builder pushes and opens a draft PR with "Closes #n". APPROVE runs `gh pr merge`
- Per-job `job.json` instead of one `board.json`, so jobs can run concurrently
  (default 3). The dashboard reads an index from `serve.mjs`
- Resume: on restart, `/factory run` picks up every non-terminal job

### v3: self-improving (later)
- `factory-lookback`: cluster reviewer CHANGES reasons across jobs and propose
  edits to the agent prompts and checks. Feeds ECC `/learn` and instincts
- Cost and latency per job on the dashboard (from `/cost-report`)
- Scheduled runs (`/schedule`) drain the queue nightly
- Browser QA through `agent-browser` or Playwright for the ux and ui reviewers

## Risks and mitigations

| Risk | Mitigation |
|------|------------|
| Token burn from parallel opus agents | Cheaper models for the ux, ui and code reviewers. Reviewers only run when checks pass. Rework capped at 2 |
| Agent "fixes" without proving it | Builder must map each acceptance criterion to a test (ECC tdd-workflow). Gate re-runs on the merge result |
| Bad merge to main | Merge uses `--no-commit`. If checks fail, `merge --abort` and the job goes to needs-human |
| Prompt injection via feature text or repo content | Agents treat spec and repo text as data. Only the researcher has web tools; it has no Bash, a domain allowlist and a write guard. `git push` denied in settings |
| ECC hooks (GateGuard) costing tokens in subagents | `.claude/settings.json` sets `ECC_DISABLED_HOOKS=pre:edit-write:gateguard-fact-force` and `GATEGUARD_BASH_ROUTINE_DISABLED=1`. Destructive-command checks stay active |
| IPv4 loopback blocked on the VPS | App, tests and dashboard bind `::1` by default (`HOST`, `TEST_HOST`, `FACTORY_HOST` override) |
