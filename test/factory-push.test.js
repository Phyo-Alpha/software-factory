import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";

/**
 * The fix job keeps push.sh unchanged. Pin what it refuses: anything but a
 * factory/NNN-slug branch (so main, dev and fix/*), a branch that is not checked
 * out in the given worktree, and a non-fast-forward push (it never forces).
 * Local bare repo as origin; no network.
 */

const PUSH = path.resolve(import.meta.dirname, "../factory/push.sh");

let dir;
let origin;
let work;

function git(cwd, ...args) {
  return execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd,
    encoding: "utf8",
  });
}

function push(branch, worktree = work) {
  return spawnSync("bash", [PUSH, branch, worktree], { encoding: "utf8" });
}

function commit(message) {
  writeFileSync(path.join(work, `${message}.txt`), message);
  git(work, "add", "-A");
  git(work, "commit", "-q", "-m", message);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "push-sh-")));
  origin = path.join(dir, "origin.git");
  work = path.join(dir, "work");
  git(dir, "init", "-q", "--bare", origin);
  git(dir, "clone", "-q", origin, work);
  commit("base");
  git(work, "push", "-q", "origin", "HEAD:refs/heads/dev");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("factory/push.sh", () => {
  it("pushes a checked-out factory/NNN-slug branch", () => {
    git(work, "checkout", "-q", "-b", "factory/001-a");
    commit("one");
    const result = push("factory/001-a");
    expect(result.status).toBe(0);
    expect(git(origin, "rev-parse", "factory/001-a")).toBe(git(work, "rev-parse", "HEAD"));
  });

  it.each(["main", "dev", "fix/small", "factory/x-no-number", "factory/001-a:refs/heads/main"])("refuses %s", (branch) => {
    const result = push(branch);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("refusing");
  });

  it("refuses a branch that is not checked out in the worktree", () => {
    git(work, "branch", "factory/002-b");
    const result = push("factory/002-b");
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("not 'factory/002-b'");
  });

  it("never forces: a non-fast-forward push fails and origin keeps its commit", () => {
    git(work, "checkout", "-q", "-b", "factory/003-c");
    commit("first");
    expect(push("factory/003-c").status).toBe(0);
    const pushed = git(origin, "rev-parse", "factory/003-c");
    git(work, "reset", "-q", "--hard", "HEAD~1");
    commit("rewritten");
    const result = push("factory/003-c");
    expect(result.status).not.toBe(0);
    expect(git(origin, "rev-parse", "factory/003-c")).toBe(pushed);
  });
});
