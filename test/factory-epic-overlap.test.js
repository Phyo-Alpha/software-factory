import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "./helpers/expect.js";
import { overlapWarnings, parsePlan, taskFiles, validateEpic } from "../factory/epic.mjs";

/**
 * Sibling tasks that change the same file must be ordered, or their jobs collide
 * at merge time. The planner lists each task's files under `## Files`, and
 * `epic.mjs validate` warns (never errors) when two such tasks can still run at once.
 * Temp dirs only: no factory/epics/, no tracker, no network, no DB.
 */

const ROOT = path.resolve(import.meta.dirname, "..");
const SHARED = "src/server/api/leads/service.ts";

const filesBody = (...paths) => `## Goal\nDo it.\n\n## Files\n${paths.map((p) => `- \`${p}\``).join("\n")}\n\n## Notes\nnone\n`;

function planMarkdown(tasks, epic = 36) {
  const json = {
    epic,
    tasks: tasks.map((t) => ({ title: `Task ${t.key}`, ...t })),
  };
  return `# Plan\n\n\`\`\`json\n${JSON.stringify(json, null, 2)}\n\`\`\`\n`;
}

const dirs = [];
function writePlan(tasks) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "epic-overlap-"));
  dirs.push(dir);
  writeFileSync(path.join(dir, "plan.md"), planMarkdown(tasks));
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

describe("taskFiles (AC2)", () => {
  it("reads bullet lines under ## Files up to the next ## heading", () => {
    const body = "## Goal\n- not/a/file.ts\n\n## Files\n- `src/a.ts`\n* ./src/b.ts\n  -   `./src/c.ts`  \nsome prose\n- src/a.ts\n\n## Notes\n- src/later.ts\n";
    expect(taskFiles(body)).toEqual(["src/a.ts", "src/b.ts", "src/c.ts"]);
  });

  it("reads to the end of the body when ## Files is last", () => {
    expect(taskFiles("## Goal\nx\n\n## Files\n- src/a.ts\n- tests/a.test.ts")).toEqual([
      "src/a.ts",
      "tests/a.test.ts",
    ]);
  });

  it("gives an empty list when there is no ## Files heading", () => {
    expect(taskFiles("## Goal\n- src/a.ts\n")).toEqual([]);
    expect(taskFiles("")).toEqual([]);
  });

  it("does not treat ### Files or ## Files extra as the heading", () => {
    expect(taskFiles("### Files\n- src/a.ts\n")).toEqual([]);
  });

  it("keeps task bodies byte for byte in parsePlan", () => {
    const body = "## Files\n- `./src/a.ts`\n\n## Notes\n  trailing  \n";
    const { tasks } = parsePlan(planMarkdown([{ key: "t1", body, blockedBy: [] }]));
    expect(tasks[0].body).toBe(body);
  });
});

describe("overlapWarnings", () => {
  it("AC3: warns once for two unordered tasks sharing a source file", () => {
    const warnings = overlapWarnings([
      { key: "t1", body: filesBody(SHARED, "tests/a.test.ts"), blockedBy: [] },
      { key: "t2", body: filesBody(SHARED), blockedBy: [] },
    ]);
    expect(warnings).toEqual([
      `warning: tasks "t1" and "t2" both change ${SHARED}, but neither is blocked by the other`,
    ]);
  });

  it("AC3: reports one line per shared path, pairs in plan order", () => {
    const warnings = overlapWarnings([
      { key: "t1", body: filesBody("src/b.ts", "src/a.ts"), blockedBy: [] },
      { key: "t2", body: filesBody("src/c.ts"), blockedBy: [] },
      { key: "t3", body: filesBody("src/a.ts", "src/b.ts", "src/c.ts"), blockedBy: [] },
    ]);
    expect(warnings).toEqual([
      'warning: tasks "t1" and "t3" both change src/b.ts, but neither is blocked by the other',
      'warning: tasks "t1" and "t3" both change src/a.ts, but neither is blocked by the other',
      'warning: tasks "t2" and "t3" both change src/c.ts, but neither is blocked by the other',
    ]);
  });

  it("AC4: no warning when one task is transitively blocked by the other", () => {
    expect(overlapWarnings([
      { key: "t1", body: filesBody(SHARED), blockedBy: [] },
      { key: "t2", body: filesBody("src/other.ts"), blockedBy: ["t1", "#12"] },
      { key: "t3", body: filesBody(SHARED), blockedBy: ["t2"] },
    ])).toEqual([]);
  });

  it("AC4: no warning with a direct blockedBy link, either direction in plan order", () => {
    expect(overlapWarnings([
      { key: "t1", body: filesBody(SHARED), blockedBy: ["t2"] },
      { key: "t2", body: filesBody(SHARED), blockedBy: [] },
    ])).toEqual([]);
  });

  it("AC5: no warning for shared test files", () => {
    const shared = [
      "tests/leads.test.ts",
      "tests/helpers/fake.ts",
      "src/server/api/leads/service.test.ts",
      "e2e/leads.spec.ts",
      "test/notes.test.js",
    ];
    expect(overlapWarnings([
      { key: "t1", body: filesBody(...shared), blockedBy: [] },
      { key: "t2", body: filesBody(...shared), blockedBy: [] },
    ])).toEqual([]);
  });

  it("AC5: docs and config still count", () => {
    expect(overlapWarnings([
      { key: "t1", body: filesBody("docs/x.md", "factory/epic.mjs"), blockedBy: [] },
      { key: "t2", body: filesBody("docs/x.md", "factory/epic.mjs"), blockedBy: [] },
    ])).toHaveLength(2);
  });

  it("AC6: no warnings when bodies have no ## Files section", () => {
    expect(overlapWarnings([
      { key: "t1", body: "## Goal\n- src/a.ts\n", blockedBy: [] },
      { key: "t2", body: "## Goal\n- src/a.ts\n", blockedBy: [] },
    ])).toEqual([]);
  });
});

describe("validateEpic warnings", () => {
  it("AC3: an overlapping plan is valid with exactly one warning", async () => {
    const dir = writePlan([
      { key: "t1", body: filesBody(SHARED), blockedBy: [] },
      { key: "t2", body: filesBody(SHARED), blockedBy: [] },
    ]);
    const result = await validateEpic(36, { dir });
    expect(result.tasks).toHaveLength(2);
    expect(result.warnings).toEqual([
      `warning: tasks "t1" and "t2" both change ${SHARED}, but neither is blocked by the other`,
    ]);
  });

  it("AC6: a plan without ## Files is valid with no warnings", async () => {
    const dir = writePlan([
      { key: "t1", body: "## Goal\nx\n", blockedBy: [] },
      { key: "t2", body: "## Goal\ny\n", blockedBy: [] },
    ]);
    expect((await validateEpic(36, { dir })).warnings).toEqual([]);
  });
});

describe("epic.mjs validate CLI", () => {
  /**
   * The CLI reads factory/epics/<n>/ next to the script, so run a copy of the script
   * from a temp factory dir. The copy never loads the tracker for `validate`.
   */
  function runValidate(tasks) {
    const root = mkdtempSync(path.join(os.tmpdir(), "epic-cli-"));
    dirs.push(root);
    const factory = path.join(root, "factory");
    mkdirSync(path.join(factory, "epics", "36"), { recursive: true });
    mkdirSync(path.join(factory, "tracker"), { recursive: true });
    writeFileSync(path.join(factory, "epic.mjs"), readFileSync(path.join(ROOT, "factory", "epic.mjs"), "utf8"));
    writeFileSync(path.join(factory, "tracker", "index.mjs"), "export async function loadTracker() { throw new Error('no tracker in tests'); }\n");
    writeFileSync(path.join(factory, "epics", "36", "plan.md"), planMarkdown(tasks));
    return execFileSync(process.execPath, [path.join(factory, "epic.mjs"), "validate", "36"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 30_000,
    });
  }

  it("AC3: prints the valid line then one warning line, and exits 0", () => {
    const out = runValidate([
      { key: "t1", body: filesBody(SHARED), blockedBy: [] },
      { key: "t2", body: filesBody(SHARED), blockedBy: [] },
    ]);
    expect(out).toBe(`plan for epic #36 is valid: 2 tasks\nwarning: tasks "t1" and "t2" both change ${SHARED}, but neither is blocked by the other\n`);
  });

  it("AC6: output is unchanged for a plan without ## Files", () => {
    const out = runValidate([{ key: "t1", body: "## Goal\nx\n", blockedBy: [] }]);
    expect(out).toBe("plan for epic #36 is valid: 1 task\n");
  });
});
