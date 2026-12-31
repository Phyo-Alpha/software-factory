import { execFile, spawn } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";
import { BOARD_LOCK, MERGE_LOCK, boardLockArgv, collectFollowups, mergeJob, mergeLockArgv, syncWithBase, } from "../factory/job.mjs";
import { runBounded, withLock } from "../factory/job-run.mjs";

/**
 * The PR merge step behind `job.mjs land`, and the board write lock.
 * Every repo here is a temp git repo with a temp bare origin; push, PR, tracker
 * and checks are stubs. Locks are temp files, never the real /tmp lock paths.
 */

const execFileAsync = promisify(execFile);
const REPO = resolve(import.meta.dirname, "..");
const JOB_CLI = join(REPO, "factory/job.mjs");
const PR_URL = "https://github.com/example/repo/pull/7";
const ID = "001-a";
const BRANCH = `factory/${ID}`;

const LOCK_DIR = mkdtempSync(join(tmpdir(), "factory-merge-lock-"));
process.env.FACTORY_BOARD_LOCK = join(LOCK_DIR, "board.lock");
process.env.FACTORY_MERGE_LOCK = join(LOCK_DIR, "merge.lock");
Object.assign(process.env, {
  GIT_AUTHOR_NAME: "Factory Test",
  GIT_AUTHOR_EMAIL: "factory-test@example.invalid",
  GIT_COMMITTER_NAME: "Factory Test",
  GIT_COMMITTER_EMAIL: "factory-test@example.invalid",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
});

let dir;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "factory-merge-test-"));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

afterAll(async () => {
  await rm(LOCK_DIR, { recursive: true, force: true });
});

async function git(cwd, ...args) {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function gitFails(cwd, ...args) {
  try {
    await execFileAsync("git", args, { cwd });
    return false;
  }
  catch {
    return true;
  }
}

async function writeFiles(root, files) {
  for (const [name, text] of Object.entries(files)) {
    await writeFile(join(root, name), text);
  }
}

async function commitFiles(cwd, files, message) {
  await writeFiles(cwd, files);
  await git(cwd, "add", "-A");
  await git(cwd, "commit", "-q", "-m", message);
}

/**
 * A bare origin on `main`, a `seed` clone that pushes base changes, and a `main`
 * clone with the job worktree at `wt` on factory/<id>.
 */
async function setupRepos(files = {}) {
  const origin = join(dir, "origin.git");
  const seed = join(dir, "seed");
  const main = join(dir, "main");
  const wt = join(dir, "worktrees", ID);
  await mkdir(origin);
  await git(origin, "init", "-q", "--bare", "-b", "main");
  await mkdir(seed);
  await git(seed, "init", "-q", "-b", "main");
  await git(seed, "remote", "add", "origin", origin);
  await commitFiles(seed, { "README.md": "base\n", ...files }, "base");
  await git(seed, "push", "-q", "origin", "main");
  await git(dir, "clone", "-q", "-b", "main", origin, main);
  await mkdir(join(dir, "worktrees"));
  await git(main, "worktree", "add", "-q", "-b", BRANCH, wt);
  return { origin, seed, main, wt };
}

async function pushBase(seed, files) {
  await commitFiles(seed, files, "dev change");
  await git(seed, "push", "-q", "origin", "main");
}

describe("sync step: clean merges (AC1)", () => {
  it("reports changed for a clean merge that brings in new base commits", async () => {
    const { seed, wt } = await setupRepos();
    await pushBase(seed, { "README.md": "base\nmore\n" });
    await commitFiles(wt, { "job.txt": "job\n" }, "job");

    expect(await syncWithBase(wt)).toEqual({ status: "changed" });
  });

  it("reports unchanged for a clean merge with nothing new on the base branch", async () => {
    const { wt } = await setupRepos();
    await commitFiles(wt, { "job.txt": "job\n" }, "job");
    const before = await git(wt, "rev-parse", "HEAD");

    expect(await syncWithBase(wt)).toEqual({ status: "unchanged" });
    expect(await git(wt, "rev-parse", "HEAD")).toBe(before);
  });
});

describe("sync step: any other conflict is refused (AC2)", () => {
  const cases = [
    [
      "a conflict in one file",
      { "README.md": "dev\n" },
      { "README.md": "job\n" },
    ],
  ];

  it.each(cases)("aborts and leaves the worktree clean for %s", async (_name, baseFiles, jobFiles) => {
    const { seed, wt } = await setupRepos();
    await pushBase(seed, baseFiles);
    await commitFiles(wt, jobFiles, "job");
    const before = await git(wt, "rev-parse", "HEAD");

    const result = await syncWithBase(wt);

    expect(result).toEqual({ status: "failed", reason: "merge conflict with main" });
    expect(await gitFails(wt, "rev-parse", "-q", "--verify", "MERGE_HEAD")).toBe(true);
    expect(await git(wt, "rev-parse", "HEAD")).toBe(before);
    expect(await git(wt, "status", "--porcelain")).toBe("");
  });

  it("reports git's message, one line, when uncommitted changes block the merge", async () => {
    const { seed, wt } = await setupRepos();
    await pushBase(seed, { "README.md": "dev\n" });
    await writeFile(join(wt, "README.md"), "dirty\n");

    const result = await syncWithBase(wt);

    expect(result.status).toBe("failed");
    expect(result.reason).not.toContain("\n");
    expect(result.reason).not.toBe("merge conflict with main");
    expect(await readFile(join(wt, "README.md"), "utf8")).toBe("dirty\n");
  });
});

/** Spawns `flock <lock> <cmd>` and resolves once the holder has the lock. */
function holdLock(lockFile, seconds) {
  return new Promise((ready, fail) => {
    const child = spawn("flock", [lockFile, "sh", "-c", `echo locked; exec sleep ${seconds}`]);
    const done = new Promise((finish) => child.on("close", () => finish()));
    child.on("error", fail);
    child.stdout.once("data", () => ready({ done }));
  });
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

describe("board write lock (AC3)", () => {
  it("waits for a process that holds the board lock, then writes the patch", async () => {
    const board = join(dir, "board.json");
    const lockFile = process.env.FACTORY_BOARD_LOCK ?? "";
    const holder = await holdLock(lockFile, "2");
    const start = Date.now();

    const result = await runCli(["board", ID, '{"stage":"review"}'], { FACTORY_BOARD: board });

    expect(result.code).toBe(0);
    expect(Date.now() - start).toBeGreaterThanOrEqual(1500);
    expect(JSON.parse(await readFile(board, "utf8")).jobs[0].stage).toBe("review");
    await holder.done;
  });

  it("keeps all 8 jobs when 8 board calls for different ids run at once", async () => {
    const board = join(dir, "board.json");
    const ids = Array.from({ length: 8 }, (_, i) => `00${i + 1}-job`);

    const results = await Promise.all(ids.map((id) => runCli(["board", id, '{"stage":"build"}'], { FACTORY_BOARD: board })));

    expect(results.map((result) => result.code)).toEqual(ids.map(() => 0));
    const jobs = JSON.parse(await readFile(board, "utf8")).jobs;
    expect(jobs.map((job) => job.id).sort()).toEqual(ids);
  });
});

describe("bounded lock waits (AC6)", () => {
  it("waits at most 600 s for the merge lock and the board lock, both under /tmp", () => {
    expect(MERGE_LOCK).toBe("/tmp/software-factory-merge.lock");
    expect(BOARD_LOCK).toBe("/tmp/software-factory-board.lock");
    const [mergeBin, mergeArgs] = mergeLockArgv();
    const [boardBin, boardArgs] = boardLockArgv();
    expect(mergeBin).toBe("flock");
    expect(mergeArgs.slice(0, 3)).toEqual(["-w", "600", MERGE_LOCK]);
    expect(boardBin).toBe("flock");
    expect(boardArgs.slice(0, 3)).toEqual(["-w", "600", BOARD_LOCK]);
  });

  it("factory/job.mjs does not import node:child_process", async () => {
    const text = await readFile(join(REPO, "factory/job.mjs"), "utf8");
    expect(text).not.toContain("node:child_process");
  });

  it("withLock gives up with 'lock wait exceeded' when the wait expires, without running the callback", async () => {
    const lockFile = join(dir, "held.lock");
    const holder = await holdLock(lockFile, "3");
    let ran = false;

    await expect(withLock(lockFile, async () => {
      ran = true;
    }, { waitSeconds: "1" })).rejects.toThrow(/lock wait exceeded/);
    expect(ran).toBe(false);
    await holder.done;
  });

  it("withLock holds the lock while the callback runs and releases it afterwards", async () => {
    const lockFile = join(dir, "own.lock");
    const value = await withLock(lockFile, async () => {
      const probe = await runBounded("flock", ["-n", lockFile, "true"]);
      return probe.code;
    });
    expect(value).not.toBe(0);
    expect((await runBounded("flock", ["-n", lockFile, "true"])).code).toBe(0);
  });
});

describe("job-id validation (AC5)", () => {
  it("collectFollowups throws on a bad job id and does not create the file", async () => {
    const file = join(dir, "followups.md");
    const jobDir = join(dir, "jobs", "x");
    await mkdir(jobDir, { recursive: true });
    await writeFile(join(jobDir, "decision.md"), "APPROVE\n\n## Follow-ups\n- item\n");

    await expect(collectFollowups(jobDir, "../x", file)).rejects.toThrow(/bad job id/);
    expect(existsSync(file)).toBe(false);
  });
});

/**
 * A run stub: git runs for real (temp repos only); push, PR, tracker are
 * recorded and answered from `answers` by their script name.
 */
function stubRun(calls, answers, origin) {
  return async (cmd, args, options = {}) => {
    if (cmd === "git")
      return runBounded(cmd, args, options);
    calls.push({ cmd, args });
    const key = args[0] === "factory/tracker/index.mjs"
      ? `tracker ${args[1]}`
      : `${args[0]} ${args[1] === "merge" ? "merge" : ""}`.trim();
    const answer = answers[key] ?? { code: 0 };
    if (key === "factory/pr.mjs merge" && answer.code === 0) {
      await git(options.cwd ?? "", "-C", join(dir, "worktrees", ID), "push", "-q", origin, `HEAD:main`);
    }
    return { code: answer.code, stdout: answer.stdout ?? "", stderr: answer.stderr ?? "" };
  };
}

async function mergeSetup() {
  const repos = await setupRepos();
  await commitFiles(repos.wt, { "job.txt": "job\n" }, "job");
  const jobDir = join(dir, "jobs", ID);
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, "issue.md"), "# #5 Some job\n");
  await writeFile(join(jobDir, "decision.md"), "APPROVE\n\n## Follow-ups\n- approver item\n");
  const boardFile = join(dir, "board.json");
  const followupsFile = join(dir, "followups.md");
  return { ...repos, jobDir, boardFile, followupsFile };
}

async function boardJob(boardFile) {
  return JSON.parse(await readFile(boardFile, "utf8")).jobs.find((job) => job.id === ID);
}

describe("mergeJob (merge flow)", () => {
  it("syncs, runs checks, pushes, merges, cleans up, releases and sets merged", async () => {
    const setup = await mergeSetup();
    await pushBase(setup.seed, { "README.md": "base\ndev\n" });
    const calls = [];
    const checked = [];

    const code = await mergeJob(ID, "5", PR_URL, {
      root: setup.main,
      boardFile: setup.boardFile,
      jobDir: setup.jobDir,
      wt: setup.wt,
      followupsFile: setup.followupsFile,
      run: stubRun(calls, {}, setup.origin),
      runChecks: async (cwd, logFile) => {
        checked.push(cwd, logFile);
        return 0;
      },
    });

    expect(code).toBe(0);
    expect(checked).toEqual([setup.wt, join(setup.jobDir, "merge-checks.log")]);
    expect(calls.map((call) => call.args.slice(0, 2).join(" "))).toEqual([
      `factory/push.sh ${BRANCH}`,
      `factory/pr.mjs merge`,
      "factory/tracker/index.mjs release",
    ]);
    expect(calls[2].args).toEqual(["factory/tracker/index.mjs", "release", "5", "--pr", PR_URL]);
    expect(existsSync(setup.wt)).toBe(false);
    expect(await gitFails(setup.main, "rev-parse", "--verify", BRANCH)).toBe(true);
    expect(await readFile(join(setup.main, "job.txt"), "utf8")).toBe("job\n");
    const job = await boardJob(setup.boardFile);
    expect(job.stage).toBe("merged");
    expect(job.reason).toBe("");
    expect(await readFile(setup.followupsFile, "utf8")).toContain("(approver) approver item");
  });

  it("skips the checks for a commit that passed them", async () => {
    const setup = await mergeSetup();
    await writeFile(join(setup.jobDir, "checked-commit"), await git(setup.wt, "rev-parse", "HEAD"));
    let checksRan = false;

    const code = await mergeJob(ID, "5", PR_URL, {
      root: setup.main,
      boardFile: setup.boardFile,
      jobDir: setup.jobDir,
      wt: setup.wt,
      followupsFile: setup.followupsFile,
      run: stubRun([], {}, setup.origin),
      runChecks: async () => {
        checksRan = true;
        return 0;
      },
    });

    expect(code).toBe(0);
    expect(checksRan).toBe(false);
  });

  const failing = async (answers, checks = 0, baseFiles, jobFiles) => {
    const setup = await mergeSetup();
    if (baseFiles)
      await pushBase(setup.seed, baseFiles);
    if (jobFiles)
      await commitFiles(setup.wt, jobFiles, "job 2");
    const calls = [];
    const code = await mergeJob(ID, "5", PR_URL, {
      root: setup.main,
      boardFile: setup.boardFile,
      jobDir: setup.jobDir,
      wt: setup.wt,
      followupsFile: setup.followupsFile,
      run: stubRun(calls, answers, setup.origin),
      runChecks: async () => checks,
    });
    return { code, calls, setup, job: await boardJob(setup.boardFile) };
  };

  const trackerReason = (calls) => calls.find((call) => call.args[1] === "needs-human")?.args;

  it("sets needs-human with the first error line when push fails, tells the tracker and collects follow-ups", async () => {
    const { code, calls, setup, job } = await failing({
      "factory/push.sh": { code: 1, stderr: `push refused: ${"x".repeat(300)}\nsecond line\n` },
    });

    expect(code).toBe(1);
    expect(job.stage).toBe("needs-human");
    expect(job.reason).toMatch(/^push refused: x+$/);
    expect(job.reason.length).toBeLessThanOrEqual(200);
    expect(trackerReason(calls)).toEqual([
      "factory/tracker/index.mjs",
      "needs-human",
      "5",
      `${job.reason}. PR: ${PR_URL}`,
    ]);
    expect(calls.some((call) => call.args[0] === "factory/pr.mjs")).toBe(false);
    expect(existsSync(setup.wt)).toBe(true);
    expect(await readFile(setup.followupsFile, "utf8")).toContain("approver item");
  });

  it("says CI outlasted the 600 s cap when pr.mjs merge exits 124", async () => {
    const { code, job } = await failing({ "factory/pr.mjs merge": { code: 124 } });

    expect(code).toBe(1);
    expect(job.stage).toBe("needs-human");
    expect(job.reason).toMatch(/600 s/);
  });

  it("sets needs-human 'checks failed after syncing main' and does not push", async () => {
    const { code, calls, job } = await failing({}, 1, { "README.md": "base\ndev\n" });

    expect(code).toBe(1);
    expect(job.reason).toBe("checks failed after syncing main");
    expect(calls.some((call) => call.args[0] === "factory/push.sh")).toBe(false);
  });

  it("sets needs-human 'merge conflict with main' for a refused conflict", async () => {
    const { code, job, setup } = await failing({}, 0, { "README.md": "dev\n" }, { "README.md": "job\n" });

    expect(code).toBe(1);
    expect(job.reason).toBe("merge conflict with main");
    expect(await git(setup.wt, "status", "--porcelain")).toBe("");
  });

  it("still sets the board and collects follow-ups when tracker needs-human fails", async () => {
    const { code, setup, job } = await failing({
      "factory/push.sh": { code: 1, stderr: "nope" },
      "tracker needs-human": { code: 1, stderr: "tracker down" },
    });

    expect(code).toBe(1);
    expect(job.stage).toBe("needs-human");
    expect(await readFile(setup.followupsFile, "utf8")).toContain("approver item");
  });
});
