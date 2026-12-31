import { describe, expect, it } from "./helpers/expect.js";
import { epicPrBody, prBody, waitForCi } from "../factory/pr.mjs";

/**
 * CI skips draft pull requests, so the skipped run sits on the very commit
 * `pr.mjs merge` is about to merge. Only a real, successful run may let it through.
 */

const SHA = "a".repeat(40);
const BRANCH = "factory/001-a";

const ciRun = (databaseId, status, conclusion = "", headSha = SHA) => ({
  databaseId,
  headSha,
  status,
  conclusion,
  url: `https://example.invalid/runs/${databaseId}`,
});

/** Answers each poll with the next list, repeating the last, on a fake clock. */
function waitWith(polls) {
  let time = 0;
  let poll = 0;
  const result = waitForCi(BRANCH, {
    run: async (args) => {
      if (args[0] === "pr") {
        return SHA;
      }
      const runs = polls[Math.min(poll, polls.length - 1)];
      poll += 1;
      return JSON.stringify(runs);
    },
    wait: async (ms) => {
      time += ms;
    },
    now: () => time,
  });
  return { result, polled: () => poll };
}

describe("waitForCi", () => {
  it("returns the head commit when its run has already passed", async () => {
    const { result, polled } = waitWith([[ciRun(1, "completed", "success")]]);
    await expect(result).resolves.toBe(SHA);
    expect(polled()).toBe(1);
  });

  it("does not take the draft's skipped run as a pass, and waits for the real one", async () => {
    const skipped = ciRun(1, "completed", "skipped");
    const { result, polled } = waitWith([
      [skipped],
      [ciRun(2, "in_progress"), skipped],
      [ciRun(2, "completed", "success"), skipped],
    ]);
    await expect(result).resolves.toBe(SHA);
    expect(polled()).toBe(3);
  });

  it.each([
    ["nothing", []],
    ["a skipped run", [ciRun(1, "completed", "skipped")]],
    ["a cancelled run", [ciRun(1, "completed", "cancelled")]],
    ["a pass on another commit", [ciRun(1, "completed", "success", "b".repeat(40))]],
  ])("refuses when there is only %s", async (_name, runs) => {
    await expect(waitWith([runs]).result).rejects.toThrow(/CI did not start/);
  });

  it("refuses when the latest run failed, even if an older one passed", async () => {
    const { result } = waitWith([
      [ciRun(1, "completed", "success"), ciRun(2, "completed", "failure")],
    ]);
    await expect(result).rejects.toThrow(/CI failure .*runs\/2/);
  });

  it("refuses when the run does not finish in time", async () => {
    await expect(waitWith([[ciRun(1, "in_progress")]]).result).rejects.toThrow(/did not finish in time/);
  });
});

describe("prBody", () => {
  it("closes the issue of a job, but not the epic of an epic branch", () => {
    expect(prBody(7, "Text")).toMatch(/^Closes #7\n\nText\n/);
    expect(epicPrBody(7, "Text")).toMatch(/^Part of #7\n\nText\n/);
  });
});
