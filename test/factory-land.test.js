import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";
import { openGate } from "../factory/job.mjs";
import { landJob, startJob } from "../factory/job-land.mjs";
import { runBounded } from "../factory/job-run.mjs";

/**
 * `start` and `land`: one epic, one branch, one pull request.
 * Git is real, in a temp repo with a temp bare origin. The tracker, the pull request
 * tool and the checks are fakes. Locks are temp files.
 */

const execFileAsync = promisify(execFile);
const LOCK_DIR = mkdtempSync(join(tmpdir(), "factory-land-lock-"));
process.env.FACTORY_BOARD_LOCK = join(LOCK_DIR, "board.lock");
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Factory Test",
  GIT_AUTHOR_EMAIL: "factory-test@example.invalid",
  GIT_COMMITTER_NAME: "Factory Test",
  GIT_COMMITTER_EMAIL: "factory-test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

const EPIC = 40;

let dir;
let main;
let issues;
let prs;
let calls;
let checks;
let checked;
let fail;

async function git(cwd, ...args) {
  return (await execFileAsync("git", args, { cwd })).stdout.trim();
}

const wt = (id) => join(dir, "worktrees", id);
const jobDir = (id) => join(dir, "jobs", id);
const board = async (id) => JSON.parse(await readFile(join(dir, "board.json"), "utf8")).jobs.find((job) => job.id === id);
const remoteBranches = async () => (await git(join(dir, "origin.git"), "for-each-ref", "--format=%(refname:short)", "refs/heads")).split("\n");

function trackerReply([command, n], markdown) {
  const issue = issues[Number(n)];
  if (command === "get" && markdown)
    return `# #${n} ${issue.title}\n`;
  if (command === "get") {
    return JSON.stringify({
      number: Number(n),
      parentIssue: issue.parent ? { number: issue.parent, title: issues[issue.parent].title } : null,
      blockedBy: (issue.blockedBy ?? []).map((number) => ({ number, state: issues[number].state })),
    });
  }
  if (command === "children") {
    const children = Object.entries(issues).filter(([, child]) => child.parent === Number(n));
    return JSON.stringify(children.map(([number, { state }]) => ({ number: Number(number), state })));
  }
  if (command === "release")
    issue.state = "closed";
  return "";
}

/** Answers like the real scripts do; `fail` makes the matching call exit 1. */
async function run(cmd, args, options = {}) {
  if (cmd === "git")
    return runBounded(cmd, args, options);
  const [script, ...rest] = args;
  const call = cmd === "gh" ? "gh edit" : [script.split("/").at(-1), ...rest.slice(0, 2)].join(" ");
  calls.push(call);
  if (fail !== null && call.startsWith(fail))
    return { code: 1, stdout: "", stderr: `${call} broke\n` };
  let stdout = "";
  if (script.endsWith("tracker/index.mjs"))
    stdout = trackerReply(rest, rest.includes("--md"));
  if (script === "factory/push.sh")
    await git(rest[1], "push", "-q", "origin", rest[0]);
  if (script === "factory/pr.mjs") {
    const [command, branch] = rest;
    if (command === "open" && !prs.includes(branch))
      prs.push(branch);
    if (command === "merge")
      await git(main, "push", "-q", "origin", `${branch}:main`);
    stdout = `https://github.com/example/repo/pull/${prs.indexOf(branch) + 1}\n`;
  }
  return { code: 0, stdout, stderr: "" };
}

const places = () => ({
  root: main,
  boardFile: join(dir, "board.json"),
  jobsDir: join(dir, "jobs"),
  worktreesDir: join(dir, "worktrees"),
  followupsFile: join(dir, "followups.md"),
  run,
  runChecks: async (cwd) => {
    checked.push(cwd);
    return checks;
  },
});

/** What the builder, the gate, the reviewers and the approver leave behind. */
async function build(id, files, decision = "APPROVE\nReason: fine.\n") {
  for (const [name, text] of Object.entries(files))
    await writeFile(join(wt(id), name), text);
  await git(wt(id), "add", "-A");
  await git(wt(id), "commit", "-q", "-m", id);
  const round = join(jobDir(id), "round-1");
  await mkdir(round, { recursive: true });
  await writeFile(join(round, "checks.md"), "CHECKS: PASS\n");
  await writeFile(join(jobDir(id), "checked-commit"), `${await git(wt(id), "rev-parse", "HEAD")}\n`);
  for (const name of ["security", "ux", "ui", "code"])
    await writeFile(join(round, `review-${name}.md`), "VERDICT: PASS\n");
  await writeFile(join(jobDir(id), "spec.md"), `# ${id} spec\n\n## Problem\nWhy ${id}.\n\n## Acceptance criteria\nAC1\n`);
  await writeFile(join(jobDir(id), "decision.md"), decision);
}

const start = (id, n) => startJob(id, String(n), places());
const land = (id, ownerApproved = false) => landJob(id, { ...places(), ownerApproved });

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-land-test-"));
  main = join(dir, "main");
  const origin = join(dir, "origin.git");
  await mkdir(origin);
  await git(origin, "init", "-q", "--bare", "-b", "main");
  await git(dir, "clone", "-q", origin, main);
  await git(main, "checkout", "-q", "-B", "main");
  await writeFile(join(main, "README.md"), "base\n");
  await git(main, "add", "-A");
  await git(main, "commit", "-q", "-m", "base");
  await git(main, "push", "-q", "-u", "origin", "main");
  issues = {
    5: { title: "Alone", state: "open" },
    [EPIC]: { title: "Big epic", state: "open" },
    41: { title: "First", state: "open", parent: EPIC },
    42: { title: "Second", state: "open", parent: EPIC, blockedBy: [41] },
  };
  prs = [];
  calls = [];
  checks = 0;
  checked = [];
  fail = null;
});

afterEach(() => rm(dir, { recursive: true, force: true }));
afterAll(() => rm(LOCK_DIR, { recursive: true, force: true }));

const BRANCH = "factory/002-epic-40";

describe("an epic", () => {
  it("puts every task in one branch and one pull request, then merges it and closes the tasks", async () => {
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    expect((await land("001-first")).code).toBe(0);
    expect(issues[41].state).toBe("open");
    expect(await remoteBranches()).toEqual([BRANCH, "main"]);
    expect(prs).toEqual([BRANCH]);

    await start("003-second", 42);
    expect(existsSync(join(wt("003-second"), "first.txt"))).toBe(true);
    expect((await readFile(join(jobDir("003-second"), "base"), "utf8")).trim()).toBe(BRANCH);
    await build("003-second", { "second.txt": "2\n" });
    expect((await land("003-second")).code).toBe(0);

    expect(prs).toEqual([BRANCH]);
    expect(checked).toEqual([]);
    expect(calls.filter((call) => call.startsWith("push.sh")).every((call) => call.includes(BRANCH))).toBe(true);
    expect(existsSync(join(main, "first.txt")) && existsSync(join(main, "second.txt"))).toBe(true);
    expect([issues[41].state, issues[42].state]).toEqual(["closed", "closed"]);
    for (const id of ["001-first", "003-second", "002-epic-40"])
      expect((await board(id)).stage).toBe("merged");
    expect(await git(main, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main");
  });

  it("goes on after a task that needs the owner, and hands over the one pull request at the end", async () => {
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" }, "ESCALATE\nReason: touches sign-in.\n");
    expect((await land("001-first")).code).toBe(0);
    await start("003-second", 42);
    await build("003-second", { "second.txt": "2\n" });

    expect((await land("003-second")).code).toBe(1);

    expect((await board("002-epic-40")).stage).toBe("needs-human");
    expect((await board("002-epic-40")).reason).toBe("#41: touches sign-in.");
    expect(calls.filter((call) => call.startsWith("index.mjs needs-human"))).toEqual(["index.mjs needs-human 40"]);
    expect(await readFile(join(jobDir("002-epic-40"), "pr-body.md"), "utf8")).toContain("**Needs the owner:** touches sign-in.");
    expect(existsSync(join(main, "first.txt"))).toBe(false);

    expect((await land("002-epic-40", true)).code).toBe(0);
    expect(existsSync(join(main, "first.txt"))).toBe(true);
    expect(issues[42].state).toBe("closed");
  });

  it.each(["ESCALATE\nReason:\n", "ESCALATE\n"])("waits for the owner when the escalation gives no reason: %j", async (decision) => {
    issues[42].state = "closed";
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" }, decision);

    expect((await land("001-first")).code).toBe(1);

    expect((await board("002-epic-40")).reason).toBe("#41: no reason given");
    expect(calls.some((call) => call.startsWith("pr.mjs merge"))).toBe(false);
  });

  it("waits for the owner when a landed task has no recorded verdict", async () => {
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    await land("001-first");
    const file = join(dir, "board.json");
    const saved = JSON.parse(await readFile(file, "utf8"));
    for (const job of saved.jobs)
      delete job.needsOwner;
    await writeFile(file, JSON.stringify(saved));
    issues[42].state = "closed";

    expect((await land("002-epic-40")).code).toBe(1);
    expect(calls.some((call) => call.startsWith("pr.mjs merge"))).toBe(false);
  });

  it("refuses a task whose blocker is not in the branch, before it claims the issue", async () => {
    await expect(start("001-second", 42)).rejects.toThrow("blocked by #41");
    expect(calls).toEqual(["index.mjs get 42"]);
    expect(existsSync(wt("001-second"))).toBe(false);
  });

  it("checks a task again when the branch moved, and sends a failure back to the builder", async () => {
    issues[42].blockedBy = [];
    await start("001-first", 41);
    await start("003-second", 42);
    await build("001-first", { "first.txt": "1\n" });
    await build("003-second", { "second.txt": "2\n" });
    await land("001-first");
    const tip = await git(wt("002-epic-40"), "rev-parse", "HEAD");

    checks = 1;
    const result = await land("003-second");

    expect(result.code).toBe(3);
    expect(result.job.reason).toBe(`checks failed after merging ${BRANCH}`);
    expect(await git(wt("002-epic-40"), "rev-parse", "HEAD")).toBe(tip);
  });

  it("sends a conflict back to the builder with a clean worktree", async () => {
    issues[42].blockedBy = [];
    await start("001-first", 41);
    await start("003-second", 42);
    await build("001-first", { "same.txt": "1\n" });
    await build("003-second", { "same.txt": "2\n" });
    await land("001-first");

    const result = await land("003-second");

    expect(result.code).toBe(3);
    expect(result.job.reason).toBe(`merge conflict with ${BRANCH}`);
    expect(await git(wt("003-second"), "status", "--porcelain")).toBe("");
  });

  it.each(["push.sh", "pr.mjs open", "gh edit"])("continues after %s failed, without a second pull request", async (broken) => {
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    fail = broken;
    expect((await land("001-first")).code).toBe(1);
    fail = null;

    expect((await land("001-first")).code).toBe(0);
    expect(prs).toEqual([BRANCH]);
    expect((await board("001-first")).reason).toBe("in the epic branch");
  });

  it("closes the issues on a second try when the merge went through but closing failed", async () => {
    issues[42].state = "closed";
    issues[41].blockedBy = [];
    issues[43] = { title: "Third", state: "open", parent: EPIC };
    await start("001-first", 41);
    await start("003-third", 43);
    await build("001-first", { "first.txt": "1\n" });
    await land("001-first");
    await build("003-third", { "third.txt": "3\n" });
    fail = "index.mjs release 43";
    expect((await land("003-third")).code).toBe(1);
    fail = null;

    expect((await land("002-epic-40")).code).toBe(0);
    expect(issues[43].state).toBe("closed");
    expect((await board("003-third")).stage).toBe("merged");
  });

  it("does not finish by itself when the tracker may list only part of the tasks", async () => {
    for (let n = 100; n < 130; n++)
      issues[n] = { title: `T${n}`, state: "closed", parent: EPIC };
    issues[42].state = "closed";
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });

    expect((await land("001-first")).code).toBe(0);
    expect(calls.some((call) => call.startsWith("pr.mjs merge"))).toBe(false);
  });
});

/** Another change reaches the base branch while a job is open. */
async function moveBase(name) {
  const clone = join(dir, `other-${name}`);
  await git(dir, "clone", "-q", "-b", "main", join(dir, "origin.git"), clone);
  await writeFile(join(clone, name), "base\n");
  await git(clone, "add", "-A");
  await git(clone, "commit", "-q", "-m", name);
  await git(clone, "push", "-q", "origin", "main");
}

describe("running land again after a failure", () => {
  it.each(["001-first", "002-epic-40"])("closes the epic's tasks when the first close failed (land %s)", async (again) => {
    issues[42].state = "closed";
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    fail = "index.mjs release 41";
    expect((await land("001-first")).code).toBe(1);
    expect(existsSync(wt("002-epic-40"))).toBe(false);
    fail = null;

    expect((await land(again)).code).toBe(0);
    expect(issues[41].state).toBe("closed");
    expect((await board("001-first")).stage).toBe("merged");
    expect((await board("002-epic-40")).stage).toBe("merged");
    expect(calls.filter((call) => call.startsWith("pr.mjs merge"))).toHaveLength(1);
  });

  it("closes a standalone issue when the first close failed", async () => {
    await start("001-alone", 5);
    await build("001-alone", { "alone.txt": "a\n" });
    fail = "index.mjs release";
    expect((await land("001-alone")).code).toBe(1);
    fail = null;

    expect((await land("001-alone")).code).toBe(0);
    expect(issues[5].state).toBe("closed");
    expect(calls.filter((call) => call.startsWith("pr.mjs merge"))).toHaveLength(1);
  });

  it("continues after CI outlasted the cap although the base branch had moved, without checking twice", async () => {
    await start("001-alone", 5);
    await build("001-alone", { "alone.txt": "a\n" });
    await moveBase("base.txt");
    fail = "pr.mjs merge";
    expect((await land("001-alone")).code).toBe(1);
    fail = null;

    expect((await land("001-alone")).code).toBe(0);
    expect(checked).toHaveLength(1);
    expect(issues[5].state).toBe("closed");
  });

  it("does not merge an epic whose checks failed after the base branch came in, until they pass", async () => {
    issues[42].state = "closed";
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    await moveBase("base.txt");
    checks = 1;
    expect((await land("001-first")).code).toBe(1);
    expect((await land("001-first")).code).toBe(1);
    expect((await land("002-epic-40", true)).code).toBe(1);
    expect(calls.some((call) => call.startsWith("pr.mjs merge"))).toBe(false);

    checks = 0;
    expect((await land("001-first")).code).toBe(0);
    expect(issues[41].state).toBe("closed");
  });
});

describe("a task that depends on finished work outside the epic", () => {
  it("is cut from an epic branch that holds it", async () => {
    issues[42].blockedBy = [5];
    await start("001-first", 41);
    await moveBase("outside.txt");
    issues[5].state = "closed";

    await start("003-second", 42);

    expect(existsSync(join(wt("003-second"), "outside.txt"))).toBe(true);
  });
});

describe("a task still in flight when the owner merges its epic", () => {
  async function mergeEpicEarly() {
    issues[42].blockedBy = [];
    await start("001-first", 41);
    await start("003-second", 42);
    await build("001-first", { "first.txt": "1\n" });
    await build("003-second", { "second.txt": "2\n" }, "ESCALATE\nReason: a migration.\n");
    await land("001-first");
    return land("002-epic-40", true);
  }

  it("goes into a new branch and pull request of the epic, and still waits for the owner", async () => {
    expect((await mergeEpicEarly()).code).toBe(0);

    expect((await land("003-second")).code).toBe(1);

    expect(prs).toEqual([BRANCH, "factory/004-epic-40"]);
    expect((await board("004-epic-40")).reason).toBe("#42: a migration.");
    expect(issues[42].state).toBe("open");

    expect((await land("004-epic-40", true)).code).toBe(0);
    expect(existsSync(join(main, "second.txt"))).toBe(true);
    expect(issues[42].state).toBe("closed");
  });

  it.each(["001-first", "002-epic-40"])("is closed with that epic when its code was already in it (land %s)", async (again) => {
    issues[43] = { title: "Third", state: "open", parent: EPIC };
    await start("001-first", 41);
    await build("001-first", { "first.txt": "1\n" });
    fail = "gh edit";
    expect((await land("001-first")).code).toBe(1);
    fail = null;
    await writeFile(join(dir, "board.json"), (await readFile(join(dir, "board.json"), "utf8")).replace(/("kind": "epic",[^}]*?"pr": )null/, `$1"https://github.com/example/repo/pull/1"`));
    fail = "index.mjs release 41";
    expect((await land("002-epic-40", true)).code).toBe(1);
    fail = null;

    expect((await land(again)).code).toBe(0);
    expect(prs).toEqual([BRANCH]);
    expect(issues[41].state).toBe("closed");
    expect((await board("001-first")).stage).toBe("merged");
    expect(existsSync(wt("001-first"))).toBe(false);
    expect(await git(main, "for-each-ref", "--format=%(refname:short)", "refs/heads")).toBe("main");
  });

  it("is refused until the clean-up of the merged epic is finished", async () => {
    fail = "index.mjs release 41";
    expect((await mergeEpicEarly()).code).toBe(1);
    // As after a failed pull: the merged branch is still there.
    await git(main, "branch", BRANCH, "main");

    await expect(land("003-second")).rejects.toThrow("run land 002-epic-40 first");
    expect(issues[42].state).toBe("open");
    expect(prs).toEqual([BRANCH]);

    fail = null;
    expect((await land("002-epic-40")).code).toBe(0);
    expect((await land("003-second")).code).toBe(1);
    expect(issues[42].state).toBe("open");
  });
});

describe("a commit the reviewers did not see", () => {
  it("needs a new round, and the old decision no longer counts", async () => {
    await start("001-alone", 5);
    await build("001-alone", { "alone.txt": "a\n" });
    await openGate(jobDir("001-alone"), 1, await git(wt("001-alone"), "rev-parse", "HEAD"));
    expect(existsSync(join(jobDir("001-alone"), "decision.md"))).toBe(true);

    await expect(openGate(jobDir("001-alone"), 1, "f".repeat(40))).rejects.toThrow("round 2");
    await openGate(jobDir("001-alone"), 2, "f".repeat(40));

    expect(existsSync(join(jobDir("001-alone"), "decision.md"))).toBe(false);
  });
});

describe("a standalone issue", () => {
  it("gets its own pull request and is merged into the base branch", async () => {
    await start("001-alone", 5);
    expect((await readFile(join(jobDir("001-alone"), "base"), "utf8")).trim()).toBe("main");
    await build("001-alone", { "alone.txt": "a\n" });

    expect((await land("001-alone")).code).toBe(0);
    expect(prs).toEqual(["factory/001-alone"]);
    expect(existsSync(join(main, "alone.txt"))).toBe(true);
    expect(issues[5].state).toBe("closed");
  });

  it("waits for the owner on ESCALATE and merges once approved", async () => {
    await start("001-alone", 5);
    await build("001-alone", { "alone.txt": "a\n" }, "ESCALATE\nReason: a migration.\n");

    expect((await land("001-alone")).code).toBe(1);
    expect((await board("001-alone")).reason).toBe("a migration.");
    expect(issues[5].state).toBe("open");

    expect((await land("001-alone", true)).code).toBe(0);
    expect(issues[5].state).toBe("closed");
  });
});

describe("land refuses, and changes nothing", () => {
  const cases = [
    ["failed checks", (id) => writeFile(join(jobDir(id), "round-1/checks.md"), "CHECKS: FAIL\n"), "not CHECKS: PASS"],
    ["a review with changes", (id) => writeFile(join(jobDir(id), "round-1/review-code.md"), "VERDICT: CHANGES\n"), "code"],
    ["a missing review", (id) => rm(join(jobDir(id), "round-1/review-security.md")), "security"],
    ["no decision", (id) => rm(join(jobDir(id), "decision.md")), "decision.md"],
    ["uncommitted work", (id) => writeFile(join(wt(id), "x.txt"), "x\n"), "uncommitted"],
    ["a commit after the checks", (id) => git(wt(id), "commit", "-q", "--allow-empty", "-m", "late"), "run the gate again"],
  ];

  it.each(cases)("with %s, even when the owner approved", async (_name, spoil, message) => {
    await start("001-alone", 5);
    await build("001-alone", { "alone.txt": "a\n" });
    await spoil("001-alone");
    calls = [];

    await expect(land("001-alone", true)).rejects.toThrow(message);
    expect(calls).toEqual([]);
    expect(await remoteBranches()).toEqual(["main"]);
  });
});

describe("the land command", () => {
  it("exits 2 with the reason, for a job that is not on the board", async () => {
    const env = {
      ...process.env,
      FACTORY_BOARD: join(dir, "board.json"),
      FACTORY_JOBS: join(dir, "jobs"),
      FACTORY_WORKTREES: join(dir, "worktrees"),
      FACTORY_FOLLOWUPS: join(dir, "followups.md"),
      FACTORY_MERGE_LOCK: join(LOCK_DIR, "merge.lock"),
    };
    const cli = join(import.meta.dirname, "../factory/job.mjs");

    await expect(execFileAsync(process.execPath, [cli, "land", "001-none"], { env })).rejects.toMatchObject({
      code: 2,
      stderr: "refusing: 001-none is not an issue job on the board\n",
    });
  });
});

describe("start refuses", () => {
  it("a main checkout with uncommitted changes, before it claims the issue", async () => {
    await writeFile(join(main, "dirty.txt"), "x\n");
    await expect(start("001-alone", 5)).rejects.toThrow("not clean");
    expect(calls).toEqual([]);
  });
});
