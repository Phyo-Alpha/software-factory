import { execFile, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";
import { CHECKS_LOCK, boundedArgv, buildPrBody, checksArgv, checksCap, collectFollowups, issueTitle, openFollowups, parseFollowups, parseVerdict, readChips, runGate, upsertJob, writeChecksResult, } from "../factory/job.mjs";

const execFileAsync = promisify(execFile);
const REPO = resolve(import.meta.dirname, "..");
const JOB_CLI = join(REPO, "factory/job.mjs");
const NOW = "2026-12-14T01:02:03.000Z";
/** Every board write takes the board lock; tests use their own lock file, never the real one. */
const LOCK_DIR = mkdtempSync(join(tmpdir(), "factory-job-lock-"));
process.env.FACTORY_BOARD_LOCK = join(LOCK_DIR, "board.lock");
process.env.FACTORY_MERGE_LOCK = join(LOCK_DIR, "merge.lock");

afterAll(async () => {
  await rm(LOCK_DIR, { recursive: true, force: true });
});

let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-job-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const startingBoard = () => ({
  jobs: [
    {
      id: "001-a",
      title: "A",
      stage: "build",
      round: 1,
      checks: "PASS",
      reviews: { security: "PASS", ux: "pending", ui: "pending", code: "pending" },
      reason: "",
      started: "2026-12-01T00:00:00.000Z",
      updated: "2026-12-01T00:00:00.000Z",
    },
  ],
  epics: [{ number: 8 }],
  other: 1,
});

async function writeBoard(board) {
  const file = join(dir, "board.json");
  await writeFile(file, `${JSON.stringify(board, null, 2)}\n`);
  return file;
}

async function runCli(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [JOB_CLI, ...args], {
      env: { ...process.env, ...env },
      timeout: 30_000,
    });
    return { code: 0, stdout, stderr };
  }
  catch (err) {
    const failure = err;
    return { code: failure.code ?? 1, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
  }
}

function runCliStdin(args, input, env = {}) {
  return new Promise((done, fail) => {
    const child = spawn(process.execPath, [JOB_CLI, ...args], { env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", fail);
    child.on("close", (code) => done({ code: code ?? 1, stdout, stderr }));
    child.stdin.end(input);
  });
}

describe("board: upsertJob (AC1)", () => {
  it("merges reviews key by key, sets stage and updated, and keeps epics and other keys", async () => {
    const file = await writeBoard(startingBoard());

    await upsertJob(file, "001-a", { reviews: { code: "CHANGES" }, stage: "review" }, { now: NOW });

    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs).toHaveLength(1);
    expect(board.jobs[0].reviews).toEqual({ security: "PASS", ux: "pending", ui: "pending", code: "CHANGES" });
    expect(board.jobs[0].stage).toBe("review");
    expect(board.jobs[0].updated).toBe(NOW);
    expect(board.jobs[0].started).toBe("2026-12-01T00:00:00.000Z");
    expect(board.epics).toEqual([{ number: 8 }]);
    expect(board.other).toBe(1);
  });

  it("appends an unknown id with the default job fields", async () => {
    const file = await writeBoard(startingBoard());

    await upsertJob(file, "002-new-thing", { title: "New" }, { now: NOW });

    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs).toHaveLength(2);
    expect(board.jobs[1]).toEqual({
      id: "002-new-thing",
      branch: "factory/002-new-thing",
      worktree: ".worktrees/002-new-thing",
      stage: "intake",
      round: 1,
      checks: "pending",
      reviews: { security: "pending", ux: "pending", ui: "pending", code: "pending" },
      reason: "",
      started: NOW,
      updated: NOW,
      title: "New",
    });
  });

  it("creates a missing board file as { jobs, epics: [] }", async () => {
    const file = join(dir, "missing", "board.json");
    await mkdir(join(dir, "missing"));

    await upsertJob(file, "003-x", { stage: "build" }, { now: NOW });

    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.epics).toEqual([]);
    expect(board.jobs.map((job) => [job.id, job.stage])).toEqual([["003-x", "build"]]);
  });

  it.each([["[1,2]"], ['"text"'], ["null"], ["{not json"], ["42"]])("rejects the patch %s and leaves the file byte-for-byte unchanged", async (patch) => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);

    const result = await runCli(["board", "001-a", patch], { FACTORY_BOARD: file });

    expect(result.code).not.toBe(0);
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it.each([["1-a"], ["001-A"], ["../001-a"], ["001_a"], ["001-"]])("rejects the id %s and leaves the file unchanged", async (id) => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);

    const result = await runCli(["board", id, '{"stage":"review"}'], { FACTORY_BOARD: file });

    expect(result.code).not.toBe(0);
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it("rejects a non-object patch passed to upsertJob directly", async () => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);

    await expect(upsertJob(file, "001-a", ["x"], { now: NOW })).rejects.toThrow(/JSON object/);
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it("the board CLI applies a patch and prints one summary line", async () => {
    const file = await writeBoard(startingBoard());

    const result = await runCli(["board", "001-a", '{"reviews":{"code":"CHANGES"},"stage":"review","reason":"r"}'], {
      FACTORY_BOARD: file,
    });

    expect(result.code).toBe(0);
    const lines = result.stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("001-a");
    expect(lines[0]).toContain("review");
    expect(lines[0]).toContain('"code":"CHANGES"');
    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs[0].reason).toBe("r");
  });
});

describe("board patch from stdin (job 113 AC4)", () => {
  it("board <id> - applies the stdin patch exactly as the argv form does", async () => {
    const viaArgv = await writeBoard(startingBoard());
    const viaStdin = join(dir, "board-stdin.json");
    await writeFile(viaStdin, await readFile(viaArgv));

    const argvResult = await runCli(["board", "001-a", '{"stage":"review"}'], { FACTORY_BOARD: viaArgv });
    const stdinResult = await runCliStdin(["board", "001-a", "-"], '{"stage":"review"}', { FACTORY_BOARD: viaStdin });

    expect(argvResult.code).toBe(0);
    expect(stdinResult.code).toBe(0);
    const strip = (board) => board.jobs.map(({ updated: _u, ...job }) => job);
    const fromArgv = JSON.parse(await readFile(viaArgv, "utf8"));
    const fromStdin = JSON.parse(await readFile(viaStdin, "utf8"));
    expect(fromStdin.jobs[0].stage).toBe("review");
    expect(strip(fromStdin)).toEqual(strip(fromArgv));
  });

  it.each([[""], ["   \n"], ["not json"], ["[1]"]])("exits 2 with usage and leaves the board byte-for-byte unchanged for stdin %j", async (input) => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);

    const result = await runCliStdin(["board", "001-a", "-"], input, { FACTORY_BOARD: file });

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/usage/);
    expect((await readFile(file)).equals(before)).toBe(true);
  });
});

describe("chips (AC2)", () => {
  it("reads each verdict from line 1 only; empty or malformed counts as CHANGES", async () => {
    const round = join(dir, "round-1");
    await mkdir(round);
    await writeFile(join(round, "review-security.md"), "VERDICT: PASS\n\nAll good.\n");
    await writeFile(join(round, "review-code.md"), "VERDICT: CHANGES\n- fix x\n");
    await writeFile(join(round, "review-ux.md"), "");
    await writeFile(join(round, "review-ui.md"), "Looks fine\nVERDICT: PASS\n");

    expect((await readChips(round)).chips).toEqual({ security: "PASS", code: "CHANGES", ux: "CHANGES", ui: "CHANGES" });
  });

  it("adds no key for a review file that does not exist", async () => {
    const round = join(dir, "round-1");
    await mkdir(round);
    await writeFile(join(round, "review-code.md"), "VERDICT: PASS\n");

    expect(await readChips(round)).toEqual({ chips: { code: "PASS" }, missing: [] });
  });

  it("returns no keys for a missing round folder", async () => {
    expect(await readChips(join(dir, "round-9"))).toEqual({ chips: {}, missing: [] });
  });

  it("sets CHANGES for an expected reviewer whose file is missing", async () => {
    const round = join(dir, "round-1");
    await mkdir(round);
    await writeFile(join(round, "review-code.md"), "VERDICT: PASS\n");
    await writeFile(join(round, "review-ui.md"), "VERDICT: PASS\nSkipped: server-only diff\n");
    await writeFile(join(round, "review-ux.md"), "PASS\n");

    expect(await readChips(round, ["security", "ux", "ui", "code"])).toEqual({
      chips: { security: "CHANGES", ux: "CHANGES", ui: "PASS", code: "PASS" },
      missing: ["review-security.md"],
    });
  });

  it.each([
    ["VERDICT: PASS", "PASS"],
    ["VERDICT:PASS", "PASS"],
    ["VERDICT: CHANGES — see below", "CHANGES"],
    ["VERDICT: PASSED", "CHANGES"],
    ["verdict: pass", "CHANGES"],
    [" VERDICT: PASS", "CHANGES"],
    ["", "CHANGES"],
  ])("parseVerdict(%j) is %s", (line, expected) => {
    expect(parseVerdict(`${line}\nmore`)).toBe(expected);
  });

  it("the chips CLI makes no board change when no review files exist", async () => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);
    const jobs = join(dir, "jobs");
    await mkdir(join(jobs, "001-a", "round-1"), { recursive: true });

    const result = await runCli(["chips", "001-a", "1"], { FACTORY_BOARD: file, FACTORY_JOBS: jobs });

    expect(result.code).toBe(0);
    expect((await readFile(file)).equals(before)).toBe(true);
  });

  it("the chips CLI writes the verdicts it found into the board", async () => {
    const file = await writeBoard(startingBoard());
    const jobs = join(dir, "jobs");
    await mkdir(join(jobs, "001-a", "round-1"), { recursive: true });
    await writeFile(join(jobs, "001-a", "round-1", "review-code.md"), "VERDICT: CHANGES\n");

    const result = await runCli(["chips", "001-a", "1"], { FACTORY_BOARD: file, FACTORY_JOBS: jobs });

    expect(result.code).toBe(0);
    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs[0].reviews).toEqual({ security: "PASS", ux: "pending", ui: "pending", code: "CHANGES" });
  });

  it("the chips CLI with a reviewer list names each missing file and sets it to CHANGES", async () => {
    const file = await writeBoard(startingBoard());
    const jobs = join(dir, "jobs");
    await mkdir(join(jobs, "001-a", "round-1"), { recursive: true });
    await writeFile(join(jobs, "001-a", "round-1", "review-code.md"), "VERDICT: PASS\n");

    const result = await runCli(["chips", "001-a", "1", "security", "ux", "ui", "code"], { FACTORY_BOARD: file, FACTORY_JOBS: jobs });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("missing round-1/review-ux.md: chip set to CHANGES");
    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs[0].reviews).toEqual({ security: "CHANGES", ux: "CHANGES", ui: "CHANGES", code: "PASS" });
  });

  it("the chips CLI refuses an unknown reviewer name", async () => {
    const result = await runCli(["chips", "001-a", "1", "design"], {});
    expect(result.code).toBe(2);
  });
});

const SPEC = `# Factory: job tools

## Problem
Scripts live in the scratchpad.

## Scope
- In: SCOPE-MARKER

## Acceptance criteria
- [ ] AC1 works

## Notes for the builder
BUILDER-MARKER
`;

const BUILD = `# Build: 104-x

## Round 1
- Summary: ROUND-MARKER

## Notes for the PR
Plain words for reviewers.
`;

describe("buildPrBody (AC3)", () => {
  it("returns title, Problem, Acceptance criteria, notes, job line and footer in order", () => {
    const body = buildPrBody(SPEC, BUILD, "104-x");

    const order = [
      "# Factory: job tools",
      "## Problem\nScripts live in the scratchpad.",
      "## Acceptance criteria\n- [ ] AC1 works",
      "## Notes for reviewers\nPlain words for reviewers.",
      "Factory job `104-x`",
      "Generated with [Claude Code]",
    ].map((part) => body.indexOf(part));
    expect(order.every((index) => index >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
  });

  it("leaves out Scope, builder notes, build rounds, session links and Closes", () => {
    const body = buildPrBody(SPEC, BUILD, "104-x");

    expect(body).not.toMatch(/Scope|SCOPE-MARKER|BUILDER-MARKER|ROUND-MARKER/);
    expect(body).not.toContain("claude.ai/code/session_");
    expect(body).not.toContain("Closes #");
  });

  it("keeps both parts of a repeated Notes for the PR heading, merged in file order", () => {
    const build = "# Build\n\n## Notes for the PR\nRound one notes.\n\n## Round 2\n- x\n\n## Notes for the PR\nRound two notes.\n";

    const body = buildPrBody(SPEC, build, "104-x");

    expect(body).toContain("## Notes for reviewers\nRound one notes.\n\nRound two notes.\n\nFactory job");
  });

  it("omits the notes heading when build.md has no Notes for the PR section", () => {
    const body = buildPrBody(SPEC, "# Build\n\n## Round 1\n- done\n", "104-x");

    expect(body).not.toContain("Notes for reviewers");
    expect(body).toContain("Factory job `104-x`");
  });

  it("throws when the spec has no Problem section", () => {
    expect(() => buildPrBody(SPEC.replace("## Problem", "## Trouble"), BUILD, "104-x")).toThrow(/Problem/);
  });

  it("throws when the spec has no Acceptance criteria section", () => {
    expect(() => buildPrBody(SPEC.replace("## Acceptance criteria", "## Criteria"), BUILD, "104-x")).toThrow(/Acceptance criteria/);
  });

  it("throws when the spec has no # title line", () => {
    expect(() => buildPrBody(SPEC.replace("# Factory: job tools\n", ""), BUILD, "104-x")).toThrow(/title/);
  });
});

describe("issueTitle", () => {
  it("strips the leading hashes and spaces from the first line", () => {
    expect(issueTitle('##  Fix "quotes" \\ here\n\nbody')).toBe('Fix "quotes" \\ here');
  });

  it("drops a leading #<n> issue number once the hashes are stripped (job 113 AC4)", () => {
    expect(issueTitle("# #254 Factory: move the PR merge step\n\nbody")).toBe("Factory: move the PR merge step");
  });

  it("keeps a title whose first line has no #<n>", () => {
    expect(issueTitle("# Fix #254 later\n")).toBe("Fix #254 later");
    expect(issueTitle("# 254 apples\n")).toBe("254 apples");
  });
});

describe("bounded runner (AC4)", () => {
  it("prefixes a plain command with timeout -k 10 600", () => {
    expect(boundedArgv("git", ["fetch", "-q", "origin"])).toEqual([
      "timeout",
      ["-k", "10", "600", "git", "fetch", "-q", "origin"],
    ]);
  });

  it("wraps a checks run in flock -w 600 on the shared lock, then the timeout", () => {
    expect(CHECKS_LOCK).toBe("/tmp/software-factory-checks.lock");
    expect(checksArgv()).toEqual([
      "flock",
      ["-w", "600", CHECKS_LOCK, "timeout", "-k", "10", "600", "bash", "factory/checks.sh"],
    ]);
  });

  it("gives one checks run a longer cap when asked, and still waits 600 s for the lock", () => {
    expect(checksArgv({ FACTORY_CHECKS_CAP: "900" })).toEqual([
      "flock",
      ["-w", "600", CHECKS_LOCK, "timeout", "-k", "10", "900", "bash", "factory/checks.sh"],
    ]);
    expect(checksCap({})).toBe("600");
    expect(checksCap({ FACTORY_CHECKS_CAP: "" })).toBe("600");
  });

  it.each(["0", "599", "901", "9000", "900s", "-900", "6e2"])("refuses a checks cap of '%s'", (value) => {
    expect(() => checksArgv({ FACTORY_CHECKS_CAP: value })).toThrow(/600 to 900 seconds/);
  });

  it("no factory/job*.mjs file hard-codes a home or scratchpad path", async () => {
    const files = (await readdir(join(REPO, "factory"))).filter((name) => /^job.*\.mjs$/.test(name));
    expect(files).toContain("job.mjs");
    for (const name of files) {
      const text = await readFile(join(REPO, "factory", name), "utf8");
      expect(text, name).not.toContain("/home/");
      expect(text, name).not.toContain("/tmp/claude");
    }
  });
});

const longLog = Array.from({ length: 80 }, (_, i) => `log line ${i + 1}`).join("\n");

describe("gate result file (AC5)", () => {
  it("writes CHECKS: PASS with the last 60 log lines in a fence on exit 0", async () => {
    const status = await writeChecksResult(dir, 2, 0, longLog);

    expect(status).toBe("PASS");
    const text = await readFile(join(dir, "round-2", "checks.md"), "utf8");
    const lines = text.split("\n");
    expect(lines[0]).toBe("CHECKS: PASS");
    expect(lines[1]).toBe("");
    expect(text).toContain("log line 21\n");
    expect(text).toContain("log line 80");
    expect(text).not.toContain("log line 20\n");
    expect(text).toMatch(/```+\n[\s\S]*log line 80\n```+\n?$/);
    expect(text).not.toContain("600 s");
  });

  it("writes CHECKS: FAIL on a non-zero exit", async () => {
    const status = await writeChecksResult(dir, 2, 1, "== tests\n FAIL tests/x.test.ts");

    expect(status).toBe("FAIL");
    const text = await readFile(join(dir, "round-2", "checks.md"), "utf8");
    expect(text.split("\n")[0]).toBe("CHECKS: FAIL");
    expect(text).not.toContain("600 s");
  });

  it("notes the 600 s cap on exit 124", async () => {
    const status = await writeChecksResult(dir, 2, 124, "== typecheck");

    expect(status).toBe("FAIL");
    const text = await readFile(join(dir, "round-2", "checks.md"), "utf8");
    expect(text.split("\n")[0]).toBe("CHECKS: FAIL");
    expect(text).toMatch(/600 s cap/);
  });

  it("reports a lock wait expiry when the run fails before checks.sh prints anything", async () => {
    const status = await writeChecksResult(dir, 2, 1, "");

    expect(status).toBe("FAIL");
    const text = await readFile(join(dir, "round-2", "checks.md"), "utf8");
    expect(text).toContain("checks lock wait exceeded 600 s");
  });

  it("uses a fence longer than any backtick run in the log", async () => {
    await writeChecksResult(dir, 2, 1, "x\n````\ny");

    const text = await readFile(join(dir, "round-2", "checks.md"), "utf8");
    expect(text).toContain("`````\nx\n````\ny\n`````");
  });

  it("runGate with a fake runner sets checks stage, writes the log, checks.md and the board result", async () => {
    const file = await writeBoard(startingBoard());
    const jobDir = join(dir, "jobs", "001-a");
    const wt = join(dir, "wt");
    await mkdir(wt);
    const stagesSeen = [];

    const fakeRunner = async (cwd, logFile) => {
      const board = JSON.parse(await readFile(file, "utf8"));
      stagesSeen.push(board.jobs[0].stage);
      expect(cwd).toBe(wt);
      await writeFile(logFile, "== tests\n ✗ broken\n");
      return 1;
    };

    const result = await runGate("001-a", 2, { boardFile: file, jobDir, wt, runChecks: fakeRunner, now: NOW });

    expect(stagesSeen).toEqual(["checks"]);
    expect(result.status).toBe("FAIL");
    expect(result.failLines).toEqual([" ✗ broken"]);
    expect(await readFile(join(jobDir, "round-2", "checks.log"), "utf8")).toContain("broken");
    expect((await readFile(join(jobDir, "round-2", "checks.md"), "utf8")).split("\n")[0]).toBe("CHECKS: FAIL");
    const board = JSON.parse(await readFile(file, "utf8"));
    expect(board.jobs[0].checks).toBe("FAIL");
  });

  it("the gate CLI refuses with exit 2 when the worktree does not exist", async () => {
    const file = await writeBoard(startingBoard());
    const before = await readFile(file);

    const result = await runCli(["gate", "001-a", "1"], {
      FACTORY_BOARD: file,
      FACTORY_JOBS: join(dir, "jobs"),
      FACTORY_WORKTREES: join(dir, "no-worktrees"),
    });

    expect(result.code).toBe(2);
    expect((await readFile(file)).equals(before)).toBe(true);
  });
});

describe("CLI argument validation", () => {
  it.each([
    [["start", "../x", "5"]],
    [["start", "001-a", "0"]],
    [["chips", "001-a", "-1"]],
    [["gate", "001-a", "abc"]],
    [["land", "../x"]],
    [["land", "001-a", "--force"]],
    [["claim", "001-a", "5"]],
    [["pr-open", "001-a", "5"]],
    [["merge", "001-a", "5", "https://github.com/example/repo/pull/7"]],
    [["board", "001-a"]],
    [["collect-followups", "../x"]],
    [["collect-followups", "001-a", "extra"]],
    [["followups", "extra"]],
    [["nope"]],
  ])("prints usage and exits 2 for %j", async (args) => {
    const file = await writeBoard(startingBoard());

    const result = await runCli(args, { FACTORY_BOARD: file, FACTORY_JOBS: join(dir, "jobs") });

    expect(result.code).toBe(2);
    expect(result.stderr).toMatch(/usage/);
  });
});

describe("SKILL.md (AC6)", () => {
  it("calls each job.mjs subcommand", async () => {
    const skill = await readFile(join(REPO, ".claude/skills/factory/SKILL.md"), "utf8");

    for (const command of ["start", "board", "chips", "gate", "land", "collect-followups", "followups"]) {
      expect(skill, command).toContain(`node factory/job.mjs ${command}`);
    }
  });

  it("leaves pull requests, pushes and merges of issue jobs to job.mjs land", async () => {
    const skill = await readFile(join(REPO, ".claude/skills/factory/SKILL.md"), "utf8");
    const issueJobs = skill.slice(skill.indexOf("## Issue job"), skill.indexOf("## Local job"));

    for (const banned of ["pr.mjs", "push.sh factory/", "git merge", "job.mjs merge", "job.mjs pr-open", "job.mjs claim"]) {
      expect(issueJobs.replace("`push.sh`, `checks.sh`, `pr.mjs`", ""), banned).not.toContain(banned);
    }
  });
});

describe("one epic, one branch, one PR", () => {
  it("SKILL.md keeps epic tasks off their own pull requests", async () => {
    const skill = await readFile(join(REPO, ".claude/skills/factory/SKILL.md"), "utf8");
    const start = skill.indexOf("## Epics");
    expect(start).toBeGreaterThanOrEqual(0);
    const section = skill.slice(start, skill.indexOf("\n## ", start + 1)).replace(/\s+/g, " ");

    expect(section).toContain("One epic, one branch, one PR");
    expect(section).toContain("no command opens a PR for a task");
    expect(section).toContain("ESCALATE does not stop the epic");
  });

  it.each(["approver", "reviewer-code", "reviewer-security", "reviewer-ui", "reviewer-ux"])("%s compares with the base it is given", async (agent) => {
    const text = await readFile(join(REPO, `.claude/agents/${agent}.md`), "utf8");
    expect(text.replace(/\s+/g, " ")).toContain("**BASE** is the branch the orchestrator gives you");
  });
});

describe("parseFollowups (AC1)", () => {
  it("returns top-level - and * bullets, joins continuations and strips check boxes", () => {
    const markdown = [
      "VERDICT: PASS",
      "",
      "## Notes",
      "- not a follow-up",
      "",
      "## Follow-ups",
      "- First item",
      "  continued here",
      "* [ ] Second `code` item 🙂",
      "- [x] Third item",
      "-    ",
      "",
      "## Later",
      "- not included",
    ].join("\n");

    expect(parseFollowups(markdown)).toEqual([
      "First item continued here",
      "Second `code` item 🙂",
      "Third item",
    ]);
  });

  it("stops at the next # heading and ignores headings inside code fences", () => {
    const markdown = [
      "## Follow-ups",
      "- One",
      "```",
      "## Not a heading",
      "```",
      "- Two",
      "# Top",
      "- Three",
    ].join("\n");

    expect(parseFollowups(markdown)).toEqual(["One", "Two"]);
  });

  it("handles CRLF line endings", () => {
    expect(parseFollowups("## Follow-ups\r\n- One\r\n  more\r\n- Two\r\n")).toEqual(["One more", "Two"]);
  });

  it("uses the first Follow-ups section when the heading appears twice", () => {
    expect(parseFollowups("## Follow-ups\n- One\n\n## Follow-ups\n- Two\n")).toEqual(["One"]);
  });

  it.each([
    ["missing section", "## Notes\n- x\n"],
    ["empty section", "## Follow-ups\n\n## Notes\n"],
    ["None", "## Follow-ups\nNone\n"],
    ["none.", "## Follow-ups\nnone.\n"],
    ["- None", "## Follow-ups\n- None\n"],
    ["- NONE.", "## Follow-ups\n- NONE.\n"],
  ])("returns [] for a %s", (_label, markdown) => {
    expect(parseFollowups(markdown)).toEqual([]);
  });
});

const FOLLOWUPS_DATE = "2026-12-14";

async function writeJobFiles(jobDir, files) {
  for (const [name, text] of Object.entries(files)) {
    const file = join(jobDir, name);
    await mkdir(join(file, ".."), { recursive: true });
    await writeFile(file, text);
  }
}

const review = (items) => `VERDICT: PASS\n\n## Notes\n\n## Follow-ups\n${items.map((item) => `- ${item}`).join("\n")}\n`;

describe("collectFollowups (AC2-AC4)", () => {
  const jobId = "248-some-job";

  it("appends one block from the latest numbered round and decision.md, keeping existing content", async () => {
    const jobDir = join(dir, "jobs", jobId);
    await writeJobFiles(jobDir, {
      "issue.md": "# #248 Some job\n\nbody\n",
      "round-1/review-code.md": review(["old round item"]),
      "round-2/review-code.md": review(["code item"]),
      "round-2/review-ui.md": review(["ui item"]),
      "round-2/review-ux.md": review(["ux item"]),
      "round-2/review-security.md": review(["security item", "second security item"]),
      "round-merge/review-code.md": review(["merge round item"]),
      "decision.md": "APPROVE\nReason: ok.\n\n## Follow-ups\n- approver item\n",
    });
    const file = join(dir, "followups.md");
    const existing = "# Follow-ups\n\n## 001-a — #1 — 2026-12-01\n- [ ] (code) earlier\n";
    await writeFile(file, existing);

    const result = await collectFollowups(jobDir, jobId, file, { now: NOW });

    expect(result).toEqual({ skipped: false, collected: 6 });
    expect(await readFile(file, "utf8")).toBe(`${existing}\n` +
      [
        `## ${jobId} — #248 — ${FOLLOWUPS_DATE}`,
        "- [ ] (security) security item",
        "- [ ] (security) second security item",
        "- [ ] (ux) ux item",
        "- [ ] (ui) ui item",
        "- [ ] (code) code item",
        "- [ ] (approver) approver item",
        "",
      ].join("\n"));
  });

  it("creates the file with just the block when it does not exist", async () => {
    const jobDir = join(dir, "jobs", jobId);
    await writeJobFiles(jobDir, { "round-1/review-code.md": review(["only item"]) });
    const file = join(dir, "followups.md");

    await collectFollowups(jobDir, jobId, file, { now: NOW });

    expect(await readFile(file, "utf8")).toBe(`## ${jobId} — local — ${FOLLOWUPS_DATE}\n- [ ] (code) only item\n`);
  });

  it("leaves the file byte-for-byte unchanged when the job was already collected", async () => {
    const jobDir = join(dir, "jobs", jobId);
    await writeJobFiles(jobDir, { "round-1/review-code.md": review(["new item"]) });
    const file = join(dir, "followups.md");
    const existing = `## ${jobId} — #248 — 2026-12-01\n- [x] (code) done\n`;
    await writeFile(file, existing);

    const result = await collectFollowups(jobDir, jobId, file, { now: NOW });

    expect(result).toEqual({ skipped: true, collected: 0 });
    expect(await readFile(file, "utf8")).toBe(existing);
  });

  it("does not treat a longer id with the same prefix as collected", async () => {
    const jobDir = join(dir, "jobs", jobId);
    await writeJobFiles(jobDir, { "decision.md": "APPROVE\n\n## Follow-ups\n- item\n" });
    const file = join(dir, "followups.md");
    await writeFile(file, `## ${jobId}-two — #9 — 2026-12-01\n- [ ] (code) other\n`);

    const result = await collectFollowups(jobDir, jobId, file, { now: NOW });

    expect(result).toEqual({ skipped: false, collected: 1 });
  });

  it.each([
    ["an empty job folder", {}],
    ["review files without a Follow-ups section", { "round-1/review-code.md": "VERDICT: PASS\n\n## Notes\n- x\n" }],
    [
      "only None sections",
      { "round-1/review-ux.md": "VERDICT: PASS\n\n## Follow-ups\nNone\n", "decision.md": "APPROVE\n\n## Follow-ups\nNone.\n" },
    ],
  ])("collects nothing and creates no file for %s", async (_label, files) => {
    const jobDir = join(dir, "jobs", jobId);
    await mkdir(jobDir, { recursive: true });
    await writeJobFiles(jobDir, files);
    const file = join(dir, "followups.md");

    const result = await collectFollowups(jobDir, jobId, file, { now: NOW });

    expect(result).toEqual({ skipped: false, collected: 0 });
    await expect(readFile(file, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("does not throw when the job folder itself is missing", async () => {
    const file = join(dir, "followups.md");

    const result = await collectFollowups(join(dir, "jobs", "missing"), jobId, file, { now: NOW });

    expect(result).toEqual({ skipped: false, collected: 0 });
    expect(await readdir(dir)).toEqual([]);
  });
});

describe("openFollowups and the followups CLI (AC5)", () => {
  it("counts unchecked lines and keeps the last 10 in file order", () => {
    const open = Array.from({ length: 12 }, (_, i) => `- [ ] (code) item ${i + 1}`);
    const text = ["## 001-a — local — 2026-12-01", open[0], "- [x] (ux) done", ...open.slice(1, 6), "- [x] (ui) done", ...open.slice(6), ""].join("\n");

    const result = openFollowups(text);

    expect(result.count).toBe(12);
    expect(result.last).toEqual(open.slice(2));
  });

  it("prints Open follow-ups: 0 and exits 0 for a missing file", async () => {
    const result = await runCli(["followups"], {
      FACTORY_BOARD: join(dir, "board.json"),
      FACTORY_JOBS: join(dir, "jobs"),
      FACTORY_WORKTREES: join(dir, "wt"),
      FACTORY_FOLLOWUPS: join(dir, "followups.md"),
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toBe("Open follow-ups: 0\n");
  });

  it("collect-followups writes the block end to end, then followups lists it", async () => {
    const jobId = "248-some-job";
    await writeJobFiles(join(dir, "jobs", jobId), {
      "issue.md": "# #248 Some job\n",
      "round-1/review-code.md": review(["code item"]),
    });
    const env = {
      FACTORY_BOARD: join(dir, "board.json"),
      FACTORY_JOBS: join(dir, "jobs"),
      FACTORY_WORKTREES: join(dir, "wt"),
      FACTORY_FOLLOWUPS: join(dir, "followups.md"),
    };

    const collected = await runCli(["collect-followups", jobId], env);
    const again = await runCli(["collect-followups", jobId], env);
    const listed = await runCli(["followups"], env);

    expect(collected.code).toBe(0);
    expect(collected.stdout).toBe(`${jobId}: collected 1 follow-ups\n`);
    expect(again.stdout).toBe(`${jobId}: already collected; unchanged\n`);
    expect(await readFile(env.FACTORY_FOLLOWUPS, "utf8")).toContain("- [ ] (code) code item");
    expect(listed.stdout).toBe("Open follow-ups: 1\n- [ ] (code) code item\n");
  });
});
