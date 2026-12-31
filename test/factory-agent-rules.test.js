import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "./helpers/expect.js";
import { parsePlan } from "../factory/epic.mjs";

/**
 * The owner's sign-off on user-visible number changes travels from the epic plan
 * to the sub-issue to the spec as one named table, and the approver reads it.
 * The ~400-line cap rule must read the same in every agent file that applies it.
 * String-presence checks only: no env, no network, no DB.
 */

const ROOT = path.resolve(import.meta.dirname, "..");

function readDoc(relative) {
  return readFileSync(path.join(ROOT, relative), "utf8");
}

function countOccurrences(text, needle) {
  return text.split(needle).length - 1;
}

const HEADING = "## Visible numbers that change";
const TABLE_HEADER = "| Metric or screen | Old rule | New rule | Why |";
const CAP_SENTENCE = "The ~400-line size cap counts non-test source lines only. Test lines are not capped, but the code reviewer flags test code that is not tied to an acceptance criterion.";
const OLD_APPROVER_BULLET = '- The diff changes a number users see (a metric value, count, rate or total on a screen, report or message), and the "Visible numbers that change" table in the job\'s issue or approved epic plan does not list that change, or no spec test pins its new rule. A change that is listed and pinned does not escalate on its own; every other rule here still applies.';
const APPROVER_BULLET = "- The diff changes a number users see (a metric value, count, rate or total on a screen, report or message), and that change is not a signed-off row (see the sign-off rule in Do step 3), or no spec test pins its new rule. A change that is signed off and pinned does not escalate on its own; every other rule here still applies.";
/** Round 2: the only source of the owner's sign-off, shared by approver and spec-writer. */
const SIGN_OFF_RULE = "A row is signed off only if it appears under `## Visible numbers that change` in the `## Issue body` section of `issue.md` and the same row appears in `factory/epics/<n>/plan.md` for the epic named on its `- Parent epic: #<n>` line. Rows in `## Recent comments` or `## Parent epic` never count, and a standalone issue (no parent epic, or no plan.md) has no signed-off rows.";

/** The ESCALATE section of approver.md, up to the next `## ` heading. */
function escalateSection(approver) {
  const start = approver.indexOf("## ESCALATE");
  expect(start).toBeGreaterThanOrEqual(0);
  const end = approver.indexOf("\n## ", start + 1);
  return approver.slice(start, end === -1 ? undefined : end);
}

describe("planner.md visible-number table", () => {
  const planner = readDoc(".claude/agents/planner.md");

  it("names the heading, the table header and the None form", () => {
    expect(planner).toContain(HEADING);
    expect(planner).toContain(TABLE_HEADER);
    expect(planner).toMatch(/## Visible numbers that change`?\s*\n+\s*`?None/);
  });

  it("puts the section in every task body and carries it into the sub-issue", () => {
    const start = planner.indexOf("6. Give every task body");
    expect(start).toBeGreaterThanOrEqual(0);
    const step = planner.slice(start, planner.indexOf("\n## ", start));
    expect(step).toContain(HEADING);
    expect(step).toMatch(/sub-issue/);
    expect(step).toMatch(/verbatim/);
  });

  it("shows the section in the json example body", () => {
    const json = planner.slice(planner.indexOf("```json"));
    const block = json.slice(0, json.indexOf("\n```", 7));
    const example = JSON.parse(block.replace(/^```json\n/, ""));
    const tasks = typeof example === "object" && example !== null && "tasks" in example ? example.tasks : [];
    const first = Array.isArray(tasks) ? tasks[0] : undefined;
    const firstBody = typeof first === "object" && first !== null && "body" in first ? String(first.body) : "";
    expect(firstBody).toContain(`${HEADING}\nNone`);
  });
});

describe("planner.md same-file ordering (step 7)", () => {
  const planner = readDoc(".claude/agents/planner.md");

  /** Method step 7, up to the next top-level `## ` heading. */
  function stepSeven() {
    const start = planner.indexOf("\n7. ");
    expect(start).toBeGreaterThan(planner.indexOf("6. Give every task body"));
    const end = planner.indexOf("\n## ", start);
    expect(end).toBeGreaterThan(start);
    expect(planner.slice(end)).toMatch(/^\n## Output: plan\.md/);
    return planner.slice(start, end);
  }

  it("adds a numbered step 7 after step 6 that lists files per task", () => {
    const step = stepSeven();
    expect(step).toContain("## Files");
    expect(step).toContain("`- `");
    expect(step).toMatch(/repo-relative/);
  });

  it("orders tasks that share a non-test source file", () => {
    const step = stepSeven();
    expect(step).toMatch(/non-test source file/);
    expect(step).toMatch(/later task/);
    expect(step).toContain("`blockedBy`");
    expect(step).toMatch(/dependency graph/);
  });

  it("shows a ## Files section with a bullet in the first json example body", () => {
    const json = planner.slice(planner.indexOf("```json"));
    const block = json.slice(0, json.indexOf("\n```", 7));
    const example = JSON.parse(block.replace(/^```json\n/, ""));
    const tasks = typeof example === "object" && example !== null && "tasks" in example ? example.tasks : [];
    const first = Array.isArray(tasks) ? tasks[0] : undefined;
    const firstBody = typeof first === "object" && first !== null && "body" in first ? String(first.body) : "";
    expect(firstBody).toMatch(/## Files\n- \S/);
  });
});

describe("spec-writer.md visible-number table", () => {
  const specWriter = readDoc(".claude/agents/spec-writer.md");
  const template = specWriter.slice(specWriter.indexOf("## Output: spec.md"), specWriter.lastIndexOf("```"));

  it("has the heading and table header in the spec.md template", () => {
    expect(template).toContain(HEADING);
    expect(template).toContain(TABLE_HEADER);
  });

  it("copies only signed-off rows, writes None, and pins each row with a test", () => {
    expect(countOccurrences(specWriter, SIGN_OFF_RULE)).toBe(1);
    expect(specWriter).toMatch(/Copy only signed-off rows/);
    expect(specWriter).toMatch(/never add rows/i);
    expect(specWriter).toMatch(/write `None`/);
    expect(specWriter).toMatch(/acceptance criterion pinned by a test/);
  });
});

describe("approver.md visible-number escalation", () => {
  const approver = readDoc(".claude/agents/approver.md");
  const section = escalateSection(approver);

  it("lists the new bullet exactly once, inside the ESCALATE list", () => {
    expect(countOccurrences(approver, APPROVER_BULLET)).toBe(1);
    expect(section).toContain(APPROVER_BULLET);
    expect(approver).not.toContain(OLD_APPROVER_BULLET);
  });

  it("states the sign-off rule once, in Do step 3", () => {
    const doStart = approver.indexOf("## Do");
    const doSection = approver.slice(doStart, approver.indexOf("\n## ", doStart + 1));
    expect(countOccurrences(approver, SIGN_OFF_RULE)).toBe(1);
    expect(doSection).toContain(SIGN_OFF_RULE);
    expect(doSection).toMatch(/not the spec's copy/);
  });

  it("keeps the existing escalation bullets verbatim", () => {
    for (const line of [
      "- The diff touches auth, sessions, crypto, secrets or permission checks",
      "- `intake.md` exists and says `Risk: high`",
      "- The issue is labelled `factory:self` (self-improvement: a human always merges)",
      "- You are not confident. When in doubt, escalate.",
      "- A UX review is a `Skipped:` stub, but the diff changes error text",
    ]) {
      expect(section).toContain(line);
    }
  });

  it("has 14 top-level bullets in the ESCALATE list", () => {
    const bullets = section.split("\n").filter((line) => line.startsWith("- "));
    expect(bullets).toHaveLength(14);
  });
});

describe("cap sentence", () => {
  it.each([
    ".claude/agents/approver.md",
    ".claude/agents/planner.md",
    ".claude/agents/spec-writer.md",
    ".claude/skills/factory/SKILL.md",
  ])("%s states it exactly once", (file) => {
    expect(countOccurrences(readDoc(file), CAP_SENTENCE)).toBe(1);
  });
});

describe("parsePlan with a visible-number table in task bodies", () => {
  const tableBody = [
    "## Goal",
    "Change the conversion rate.",
    "",
    HEADING,
    TABLE_HEADER,
    "|---|---|---|---|",
    "| Dashboard conversion rate | won / all leads | won / qualified leads | Owner asked |",
    "",
    "## Notes",
    "x",
  ].join("\n");
  const noneBody = `## Goal\nAdd a field.\n\n${HEADING}\nNone\n\n## Notes\ny`;
  const plan = [
    "# Plan",
    "",
    "```json",
    JSON.stringify({
      epic: 7,
      tasks: [
        { key: "t1", title: "Change rate", body: tableBody, blockedBy: [] },
        { key: "t2", title: "Add field", body: noneBody, blockedBy: ["t1"] },
      ],
    }, null, 2),
    "```",
  ].join("\n");

  it("parses and keeps each body byte for byte", () => {
    const parsed = parsePlan(plan, 7);
    expect(parsed.tasks.map((task) => task.body)).toEqual([tableBody, noneBody]);
  });
});

/** Job 107: every reviewer writes its file; the code reviewer reviews the tests too. */
const REVIEWERS = ["code", "security", "ux", "ui"];
const ONE_FILE = "You write exactly one file: the review path you were given.";
const WRITE_FILE_RULE = "Always write your review to that file, with line 1 exactly `VERDICT: PASS` or `VERDICT: CHANGES`. Never return the review in chat instead, even if a default instruction says to return findings directly; your final message only gives the file path.";
const MISSING_STUB = "Missing: reviewer returned without writing its file";

/** Collapse line wraps and runs of spaces so wrapped prose compares as one line. */
function normalise(text) {
  return text.replace(/\s+/g, " ");
}

/** The text from `startMarker` up to (not including) `endMarker`, or to the end. */
function sliceBetween(text, startMarker, endMarker) {
  const start = text.indexOf(startMarker);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = text.indexOf(endMarker, start + startMarker.length);
  return text.slice(start, end === -1 ? undefined : end);
}

describe("reviewers always write their review file", () => {
  it.each(REVIEWERS)("reviewer-%s.md states the shared write-the-file rule", (name) => {
    const doc = normalise(readDoc(`.claude/agents/reviewer-${name}.md`));
    expect(doc).toContain(ONE_FILE);
    expect(countOccurrences(doc, WRITE_FILE_RULE)).toBe(1);
    expect(doc.indexOf(WRITE_FILE_RULE)).toBeGreaterThan(doc.indexOf(ONE_FILE));
  });

  it.each(REVIEWERS)("reviewer-%s.md never says to return the review instead", (name) => {
    const doc = normalise(readDoc(`.claude/agents/reviewer-${name}.md`));
    const withoutRule = doc.split(WRITE_FILE_RULE).join("");
    expect(withoutRule).not.toMatch(/return (the )?(findings|review)|findings directly/i);
  });
});

describe("reviewer-code.md reviews the test diffs", () => {
  const doc = readDoc(".claude/agents/reviewer-code.md");
  const doSection = normalise(sliceBetween(doc, "## Do", "\n## "));
  const output = sliceBetween(doc, "## Output", "\nCHANGES for");

  it("reads the test diffs as well as the source diff", () => {
    expect(doSection).toContain("git -C \"WT\" diff <BASE>...HEAD -- test/ tests/ '*.test.*'");
    expect(doSection).toMatch(/as well as the source diff/);
  });

  it("judges whether each guard or regression test would fail if its behaviour broke", () => {
    expect(doSection).toMatch(/each guard or regression test/);
    expect(doSection).toContain("would fail if the behaviour it protects broke");
    expect(doSection).toMatch(/would still pass is a CHANGES item/);
  });

  it("checks planted-bug evidence and never asks the reviewer to plant a bug", () => {
    expect(doSection).toContain("never plant bugs");
    expect(doSection.replace(/never plant bugs/g, "")).not.toMatch(/plant (a |the )?bugs?\b/i);
  });

  it("makes a changed or removed expect line the spec does not allow a CHANGES item", () => {
    expect(doSection).toMatch(/`expect` line changed or removed in the diff .*the spec does not explicitly allow is a CHANGES item/);
  });

  it("flags test code not tied to an acceptance criterion without copying the cap sentence", () => {
    expect(doSection).toContain("Test code not tied to an acceptance criterion is a CHANGES item.");
    expect(doc).not.toContain(CAP_SENTENCE);
  });

  it("puts a Test review section between AC coverage and Required changes", () => {
    const coverage = output.indexOf("## AC coverage");
    const testReview = output.indexOf("## Test review");
    const required = output.indexOf("## Required changes");
    expect(coverage).toBeGreaterThanOrEqual(0);
    expect(testReview).toBeGreaterThan(coverage);
    expect(required).toBeGreaterThan(testReview);
    const testReviewBody = output.slice(testReview, required);
    expect(testReviewBody).toMatch(/would fail if broken/);
    expect(testReviewBody).toMatch(/expect/);
  });

  it("keeps the first-line verdict rule unchanged", () => {
    expect(doc).toContain("## Output (the first line must be exactly one of these)\n`VERDICT: PASS` or `VERDICT: CHANGES`, then:");
  });
});

describe("SKILL.md treats a reviewer that skips its file as CHANGES", () => {
  const skill = readDoc(".claude/skills/factory/SKILL.md");
  const research = normalise(sliceBetween(skill, "3. **Research.**", "4. **Spec.**"));
  const review = normalise(sliceBetween(skill, "3. **Review round N.**", "4. **Rework.**"));
  const rules = normalise(sliceBetween(skill, "## Rules", "\n## "));

  it("the review round writes a CHANGES stub for a reviewer that wrote no file, then runs chips", () => {
    expect(review).toMatch(/reviewer that returns without writing its file counts as CHANGES/);
    expect(review).toContain("`JOB/round-<N>/review-<name>.md` with first line `VERDICT: CHANGES`");
    expect(review).toContain(MISSING_STUB);
    expect(review.indexOf(MISSING_STUB)).toBeLessThan(review.indexOf("node factory/job.mjs chips <id> <N>"));
  });

  it.each([
    ["research step", research],
    ["review round", review],
    ["Rules", rules],
  ])("the %s says a missing or malformed review file", (_label, section) => {
    expect(section).toMatch(/missing or malformed review file/);
  });

  it("the Rules cover an agent that does not write its own file", () => {
    expect(rules).toMatch(/or does not write its own file, treat the round as CHANGES/);
  });
});

/** Job 111: reviewers and the approver end their file with a Follow-ups section that job.mjs collects. */
const FOLLOWUPS_SENTENCE = "End the file with a `## Follow-ups` section: one bullet per non-blocking follow-up, or the line `None`. Keep personal data out of it.";
const FOLLOWUPS_AGENTS = ["reviewer-code", "reviewer-security", "reviewer-ui", "reviewer-ux", "approver"];

/** Every ```markdown block after the `## Output` heading. */
function outputTemplates(doc) {
  const output = doc.slice(doc.indexOf("## Output"));
  return [...output.matchAll(/```markdown\n([\s\S]*?)\n```/g)].map((match) => match[1] ?? "");
}

describe("agents end their file with a Follow-ups section", () => {
  it.each(FOLLOWUPS_AGENTS)("%s.md states the pinned follow-ups sentence once", (name) => {
    const doc = normalise(readDoc(`.claude/agents/${name}.md`));
    expect(countOccurrences(doc, FOLLOWUPS_SENTENCE)).toBe(1);
  });

  it.each(FOLLOWUPS_AGENTS)("every output template in %s.md ends with a ## Follow-ups heading", (name) => {
    const templates = outputTemplates(readDoc(`.claude/agents/${name}.md`));
    expect(templates.length).toBeGreaterThan(0);
    for (const template of templates) {
      const headings = template.split("\n").filter((line) => /^#{1,6} /.test(line));
      expect(headings.at(-1)).toBe("## Follow-ups");
    }
  });

  it("approver.md and reviewer-security.md each have two templates", () => {
    expect(outputTemplates(readDoc(".claude/agents/approver.md"))).toHaveLength(2);
    expect(outputTemplates(readDoc(".claude/agents/reviewer-security.md"))).toHaveLength(2);
  });
});

describe("SKILL.md collects follow-ups", () => {
  const skill = readDoc(".claude/skills/factory/SKILL.md");
  const contract = normalise(sliceBetween(skill, "## board.json contract", "\n## "));

  it("runs collect-followups right after a board stage becomes merged or needs-human", () => {
    const rule = normalise(sliceBetween(skill, "## board.json contract", "\n## ")
      .split("\n\n")
      .find((paragraph) => paragraph.includes("node factory/job.mjs collect-followups <id>")) ?? "");
    expect(contract).toContain("node factory/job.mjs collect-followups <id>");
    expect(rule).toMatch(/`merged`/);
    expect(rule).toMatch(/`needs-human`/);
    expect(contract).toMatch(/never copy follow-ups by hand/);
    expect(contract).toMatch(/Research integrity gate/);
  });

  it("lists both subcommands in the tools block", () => {
    const tools = sliceBetween(skill, "## Tools you call", "\n## ");
    expect(tools).toContain("node factory/job.mjs collect-followups <id>");
    expect(tools).toContain("node factory/job.mjs followups");
  });

  it("the status row runs followups and still changes nothing", () => {
    const row = skill.split("\n").find((line) => line.startsWith("| `status` |")) ?? "";
    expect(row).toContain("node factory/job.mjs followups");
    expect(row).toContain("Change nothing");
  });

  it("keeps the research integrity gate breach path free of factory scripts", () => {
    const gate = normalise(sliceBetween(skill, "## Research integrity gate", "\n## "));
    expect(gate).not.toContain("collect-followups");
  });
});

describe(".gitignore", () => {
  it("ignores factory/followups.md in the runtime state block", () => {
    const block = sliceBetween(readDoc(".gitignore"), "node_modules/", "\n\n");
    expect(block.split("\n")).toContain("factory/followups.md");
  });
});

describe("signed-off visible numbers get a real UX review", () => {
  const skill = normalise(readDoc(".claude/skills/factory/SKILL.md"));
  const approver = normalise(escalateSection(readDoc(".claude/agents/approver.md")));

  it("SKILL.md always runs reviewer-ux when the issue has a visible-number table", () => {
    expect(skill).toContain("Always run `reviewer-ux` when the issue body has a `## Visible numbers that change` table with at least one row, even on a server-only diff.");
  });

  it("the approver escalates a skipped UX review on an issue with a visible-number table", () => {
    expect(approver).toMatch(/`Skipped:` stub, but .*`## Visible numbers that change` table with at least one row/);
  });
});

describe("one critical test shown to fail on a planted bug", () => {
  const builder = normalise(readDoc(".claude/agents/builder.md"));
  const reviewer = normalise(readDoc(".claude/agents/reviewer-code.md"));

  it("the builder records the test, line, mutation and failing assertion, and never commits the mutation", () => {
    expect(builder).toContain("One critical test, shown to fail on a planted bug.");
    expect(builder).toContain("Never commit the mutation");
    expect(builder).toContain("- Planted bug: test");
    expect(builder).toContain("`Planted bug: no runtime change`");
  });

  it("reviewer-code returns CHANGES on missing evidence and accepts no runtime change", () => {
    expect(reviewer).toMatch(/Missing evidence, or a test that would still pass with that mutation, is a CHANGES item/);
    expect(reviewer).toContain("`Planted bug: no runtime change` is accepted");
  });
});

describe("SKILL.md lets small changes skip the pipeline", () => {
  it("states the owner rule", () => {
    expect(normalise(readDoc(".claude/skills/factory/SKILL.md"))).toContain("**Small changes skip the pipeline.**");
  });
});

describe("SKILL.md fix job", () => {
  const skill = readDoc(".claude/skills/factory/SKILL.md");
  const section = normalise(sliceBetween(skill, "## Fix job (`fix <n>`)", "\n## "));

  it("lists the fix command in the commands table", () => {
    expect(skill.split("\n").some((line) => line.startsWith("| `fix <n>` / `fix <text>` |"))).toBe(true);
  });

  it("runs the checks gate, skips reviewers with a stub, and lands with job.mjs land", () => {
    expect(section).toContain("node factory/job.mjs gate <id> 1");
    expect(section).toContain("`Skipped: fix job`");
    expect(section).toContain("node factory/job.mjs land <id>");
  });

  it("stops for the owner on owner-only files and factory:self issues", () => {
    expect(section).toMatch(/`ESCALATE`.*owner-only file .*labelled `factory:self`/);
  });

  it("keeps push.sh unchanged", () => {
    expect(section).toContain("`push.sh` is unchanged");
  });
});
