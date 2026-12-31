import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync, } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "./helpers/expect.js";

/**
 * Factory/formal.sh must never report a pass it did not see. Quint, Java and
 * systemd-run are fakes in a temp repo, so this suite needs none of them.
 */

const REPO = path.resolve(import.meta.dirname, "..");
const SPEC = "specs/flow.qnt";
const MODELLED = "src/queue.ts";
const HEADER = [`@models ${MODELLED}`, "@check Fixed once pass", "@check Broken once violation"];

const OK = "echo '[ok] No violation found (5ms).'; exit 0";
const VIOLATION = "echo 'Error: Invariant q_inv is violated.'; echo '[violation] Found an issue (5ms).'; exit 1";

let dir;
let work;
let bin;
let calls;

function git(...args) {
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...args], {
    cwd: work,
  });
}

function write(file, text) {
  mkdirSync(path.dirname(path.join(work, file)), { recursive: true });
  writeFileSync(path.join(work, file), text);
}

function script(file, body) {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
}

const spec = (lines) => `/**\n${lines.map((line) => ` * ${line}`).join("\n")}\n */\nmodule Fixed {}\n`;

/** The verify answers for each module; typecheck and test pass unless told otherwise. */
function fakeQuint({ fixed = OK, broken = VIOLATION, typecheck = "exit 0", test = "exit 0" } = {}) {
  script(path.join(work, "node_modules/.bin/quint"), `echo "$*" >> "${calls}"
case "$1 $*" in
  typecheck*) ${typecheck};;
  test*) ${test};;
  *--main=Fixed*) ${fixed};;
  *) ${broken};;
esac`);
}

function formal(...args) {
  const result = spawnSync("bash", ["factory/formal.sh", ...args], {
    cwd: work,
    encoding: "utf8",
    env: { HOME: dir, PATH: bin, TMPDIR: dir },
  });
  return { code: result.status, out: result.stdout + result.stderr };
}

const quintCalls = () => (existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : []);

beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), "formal-sh-")));
  work = path.join(dir, "work");
  bin = path.join(dir, "bin");
  calls = path.join(dir, "calls");
  mkdirSync(work);
  mkdirSync(bin);
  // Only these tools are on PATH, so a missing Java stays missing on any machine.
  for (const tool of [
    "bash",
    "cut",
    "dirname",
    "git",
    "grep",
    "head",
    "mktemp",
    "node",
    "nice",
    "rm",
    "sed",
    "sort",
    "tail",
    "timeout",
    "tr",
  ]) {
    symlinkSync(execFileSync("which", [tool], { encoding: "utf8" }).trim(), path.join(bin, tool));
  }
  script(path.join(bin, "java"), `echo 'openjdk version "21.0.4" 2026-07-16' >&2`);
  script(path.join(bin, "systemd-run"), `echo "limits $*" >> "${calls}"
while [[ $1 == -* ]]; do [ "$1" = -p ] && shift; shift; done
exec "$@"`);
  mkdirSync(path.join(work, "factory"));
  copyFileSync(path.join(REPO, "factory/formal.sh"), path.join(work, "factory/formal.sh"));
  write("factory/config.json", '{ "baseBranch": "main" }\n');
  fakeQuint();
  write(".gitignore", "node_modules\n");
  write(SPEC, spec(HEADER));
  write(MODELLED, "export const a = 1;\n");
  write("src/other.ts", "export const b = 1;\n");
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("switch", "-q", "-c", "factory/001-a");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("which specs run", () => {
  it("starts nothing when the branch touches no spec and no modelled file", () => {
    write("src/other.ts", "export const b = 2;\n");
    git("commit", "-qam", "other");
    const { code, out } = formal();
    expect(out).toContain("no model affected");
    expect(code).toBe(0);
    expect(quintCalls()).toEqual([]);
  });

  it.each([
    [
      "a committed change to a modelled file",
      () => {
        write(MODELLED, "export const a = 2;\n");
        git("commit", "-qam", "queue");
      },
    ],
    ["an uncommitted change to a modelled file", () => write(MODELLED, "export const a = 2;\n")],
    ["a change to the spec", () => write(SPEC, `${spec(HEADER)}// more\n`)],
  ])("runs on %s", (_name, change) => {
    change();
    const { code, out } = formal();
    expect(out).toContain("FORMAL OK");
    expect(code).toBe(0);
  });

  it("runs only the affected spec, or every spec with --all", () => {
    write("specs/second.qnt", spec(["@models src/other.ts", ...HEADER.slice(1)]));
    git("add", "-A");
    git("commit", "-q", "-m", "second");
    git("branch", "-f", "main");
    write(MODELLED, "export const a = 2;\n");
    expect(formal().out).not.toContain("second.qnt");
    expect(formal("--all").out).toContain("second.qnt");
  });

  it("fails when it cannot compare with the base branch", () => {
    git("branch", "-D", "main");
    expect(formal()).toMatchObject({
      code: 1,
      out: expect.stringContaining("compare this branch with"),
    });
  });
});

describe("declarations", () => {
  it.each([
    ["no @models", HEADER.slice(1), "no '@models <path>' line"],
    ["no expected pass", [HEADER[0], HEADER[2]], "expects pass"],
    ["no expected violation", [HEADER[0], HEADER[1]], "expects violation"],
    ["an unknown result", [...HEADER, "@check Fixed once maybe"], "need '@check"],
    ["an option in place of a module", [...HEADER, "@check --init=x once pass"], "need '@check"],
  ])("fails on %s, naming the file", (_name, lines, message) => {
    write(SPEC, spec(lines));
    const { code, out } = formal();
    expect(code).toBe(1);
    expect(out).toContain(SPEC);
    expect(out).toContain(message);
  });

  it("fails when a modelled file was renamed, naming the old path", () => {
    git("mv", MODELLED, "src/jobs.ts");
    const { code, out } = formal();
    expect(code).toBe(1);
    expect(out).toContain(`models '${MODELLED}', which does not exist`);
  });
});

describe("results", () => {
  it("runs each check with TLC under the limits", () => {
    expect(formal("--all").code).toBe(0);
    const verify = quintCalls().filter((line) => line.startsWith("limits") && line.includes(" verify "));
    expect(verify).toHaveLength(2);
    for (const line of verify) {
      expect(line).toContain("--backend=tlc");
      expect(line).toContain("MemoryMax=2G -p MemorySwapMax=0 -p CPUQuota=100%");
      expect(line).toMatch(/nice -n 15 timeout -k 5 1[012]\d /);
    }
  });

  it.each([
    ["the fixed model breaks its rule", { fixed: VIOLATION }, "expected pass, got violation"],
    ["the broken model shows no bug", { broken: OK }, "expected violation, got pass"],
    [
      "the broken model stops on another error",
      { broken: "echo 'error: parse failed'; exit 1" },
      "expected violation, got error",
    ],
    [
      "a violation is not of an invariant",
      { broken: "echo '[violation] Found an issue (5ms).'; exit 1" },
      "expected violation, got error",
    ],
    ["Quint exits 0 without a result", { fixed: "exit 0" }, "expected pass, got error"],
    ["the typecheck fails", { typecheck: "exit 1" }, "typecheck"],
    ["a scenario test fails", { test: "exit 1" }, "quint test"],
    ["a run is killed at a limit", { fixed: "exit 137" }, "Make the model smaller"],
    ["a run times out", { fixed: "exit 124" }, "Make the model smaller"],
  ])("fails when %s", (_name, answers, message) => {
    fakeQuint(answers);
    const { code, out } = formal("--all");
    expect(code).toBe(1);
    expect(out).toContain(message);
    expect(out).not.toContain("FORMAL OK");
  });
});

describe("missing tools", () => {
  it.each([
    ["Java", () => rmSync(path.join(bin, "java")), "Java 21 or later is missing"],
    [
      "a recent Java",
      () => script(path.join(bin, "java"), `echo 'openjdk version "17.0.1"' >&2`),
      "found 17",
    ],
    [
      "Quint",
      () => rmSync(path.join(work, "node_modules"), { recursive: true }),
      "Quint is not installed",
    ],
    ["systemd-run", () => rmSync(path.join(bin, "systemd-run")), "systemd-run is missing"],
  ])("fails without %s", (_name, remove, message) => {
    remove();
    expect(formal("--all")).toMatchObject({ code: 1, out: expect.stringContaining(message) });
  });
});

it("passes without any spec, and without git history", () => {
  rmSync(path.join(work, "specs"), { recursive: true });
  rmSync(path.join(work, ".git"), { recursive: true });
  expect(formal()).toEqual({ code: 0, out: "formal: no specs\n" });
});

it("compares with origin when a CI checkout has no local base branch", () => {
  git("update-ref", "refs/remotes/origin/main", "main");
  git("branch", "-D", "main");
  write(MODELLED, "export const a = 2;\n");
  expect(formal().out).toContain("FORMAL OK");
});

it("the checks gate runs the model check, and Formal: yes always goes to the owner", () => {
  const read = (file) => readFileSync(path.join(REPO, file), "utf8");
  expect(read("factory/checks.sh")).toMatch(/^bash factory\/formal\.sh$/m);
  expect(read(".claude/agents/intake.md")).toMatch(/^Formal: yes \| no/m);
  expect(read(".claude/agents/approver.md")).toMatch(/^- `intake\.md` says `Formal: yes`/m);
});
