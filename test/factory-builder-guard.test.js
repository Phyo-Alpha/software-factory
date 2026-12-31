import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";
import { decide } from "../factory/hooks/builder-guard.mjs";

/**
 * The builder may write only inside its job's worktree and its build.md.
 * Real temp folders, no network, no DB.
 */

const HOOK = path.resolve(import.meta.dirname, "../factory/hooks/builder-guard.mjs");

let root;

beforeEach(() => {
  root = realpathSync(mkdtempSync(path.join(tmpdir(), "builder-guard-")));
  mkdirSync(path.join(root, ".worktrees", "007-thing", "src"), { recursive: true });
  mkdirSync(path.join(root, "factory", "jobs", "007-thing", "round-1"), { recursive: true });
  mkdirSync(path.join(root, "factory", "epics", "9"), { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function write(filePath, agent = "builder", tool = "Write") {
  return decide({ agent_type: agent, tool_name: tool, tool_input: { file_path: filePath } }, root);
}

describe("allowed paths", () => {
  it.each([
    ".worktrees/007-thing/src/a.ts",
    ".worktrees/007-thing/src/new/deep/file.ts",
    ".worktrees/007-thing/tests/x.test.ts",
    "factory/jobs/007-thing/build.md",
  ])("allows %s", (rel) => {
    expect(write(path.join(root, rel))).toEqual({ allow: true });
  });

  it("allows Edit and NotebookEdit inside the worktree", () => {
    expect(write(path.join(root, ".worktrees/007-thing/src/a.ts"), "builder", "Edit").allow).toBe(true);
    const notebook = decide({ agent_type: "builder", tool_name: "NotebookEdit", tool_input: { notebook_path: path.join(root, ".worktrees/007-thing/n.ipynb") } }, root);
    expect(notebook.allow).toBe(true);
  });
});

describe("blocked paths", () => {
  it.each([
    "factory/jobs/007-thing/issue.md",
    "factory/jobs/007-thing/intake.md",
    "factory/jobs/007-thing/spec.md",
    "factory/jobs/007-thing/decision.md",
    "factory/jobs/007-thing/round-1/review-code.md",
    "factory/jobs/008-other/build.md",
    "factory/epics/9/plan.md",
    "factory/board.json",
    "src/server/api/index.ts",
    ".claude/settings.json",
    ".worktrees/007-thing/.git",
    ".worktrees/007-thing/.git/config",
    ".worktrees/008-missing/src/a.ts",
    ".worktrees/not-a-job/src/a.ts",
  ])("blocks %s", (rel) => {
    expect(write(path.join(root, rel)).allow).toBe(false);
  });

  it("blocks paths outside the project", () => {
    expect(write("/etc/passwd").allow).toBe(false);
  });

  it("blocks .. traversal out of the worktree", () => {
    expect(write(path.join(root, ".worktrees/007-thing/../../factory/board.json")).allow).toBe(false);
    expect(write(`${root}/.worktrees/007-thing/src/../../../factory/jobs/007-thing/spec.md`).allow).toBe(false);
  });

  it("blocks a symlinked folder inside the worktree that points outside it", () => {
    symlinkSync(path.join(root, "factory", "jobs", "007-thing"), path.join(root, ".worktrees", "007-thing", "escape"));
    expect(write(path.join(root, ".worktrees/007-thing/escape/spec.md")).allow).toBe(false);
  });

  it("blocks a file that is itself a symlink", () => {
    const outside = path.join(root, "factory", "board.json");
    writeFileSync(outside, "{}");
    symlinkSync(outside, path.join(root, ".worktrees", "007-thing", "board.json"));
    expect(write(path.join(root, ".worktrees/007-thing/board.json")).allow).toBe(false);
  });

  it("blocks a build.md that is a symlink", () => {
    const spec = path.join(root, "factory", "jobs", "007-thing", "spec.md");
    writeFileSync(spec, "x");
    symlinkSync(spec, path.join(root, "factory", "jobs", "007-thing", "build.md"));
    expect(write(path.join(root, "factory/jobs/007-thing/build.md")).allow).toBe(false);
  });
});

describe("fails closed", () => {
  it("blocks unreadable input", () => {
    expect(decide(null, root).allow).toBe(false);
  });

  it("blocks a builder write with no path or no project root", () => {
    expect(decide({ agent_type: "builder", tool_name: "Write", tool_input: {} }, root).allow).toBe(false);
    expect(decide({ agent_type: "builder", tool_name: "Write", tool_input: { file_path: "/x" } }, "").allow).toBe(false);
  });

  it("leaves other agents and the main session alone", () => {
    expect(write(path.join(root, "factory/board.json"), "reviewer-code").allow).toBe(true);
    expect(decide({ tool_name: "Write", tool_input: { file_path: path.join(root, "factory/board.json") } }, root).allow).toBe(true);
  });

  it("exits 2 on unparseable stdin and 0 for an allowed write", async () => {
    const run = (stdin) => new Promise((resolve) => {
      const child = execFile(process.execPath, [HOOK], { env: { ...process.env, CLAUDE_PROJECT_DIR: root } }, (err) => resolve(err ? (err.code ?? 1) : 0));
      child.stdin?.end(stdin);
    });
    expect(await run("not json")).toBe(2);
    const ok = JSON.stringify({ agent_type: "builder", tool_name: "Write", tool_input: { file_path: path.join(root, ".worktrees/007-thing/src/a.ts") } });
    expect(await run(ok)).toBe(0);
  });
});

describe(".claude/settings.json wiring", () => {
  it("runs builder-guard.mjs on file writes", async () => {
    const { readFile } = await import("node:fs/promises");
    const settings = JSON.parse(await readFile(path.resolve(import.meta.dirname, "../.claude/settings.json"), "utf8"));
    const commands = settings.hooks.PreToolUse
      .filter((entry) => entry.matcher.split("|").includes("Write") && entry.matcher.split("|").includes("Edit"))
      .flatMap((entry) => entry.hooks.map((hook) => hook.command));
    expect(commands).toContain('node "$CLAUDE_PROJECT_DIR/factory/hooks/builder-guard.mjs"');
  });
});
