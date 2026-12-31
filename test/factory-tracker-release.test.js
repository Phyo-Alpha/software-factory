import { describe, expect, it } from "./helpers/expect.js";
import { createTracker } from "../factory/tracker/github.mjs";
import { parseReleaseArgs } from "../factory/tracker/index.mjs";

/**
 * `tracker release <n> --pr <url>` closes the issue after its PR merges into
 * the base branch, records the PR in a factory comment, and closes the parent epic once
 * its last sub-issue is closed. "Closes #n" only fires on the
 * default branch, so without this the orchestrator had to close issues and epics by hand.
 * The tracker runs against a fake `gh` runner backed by an in-memory map: no gh,
 * no network, no real tracker.
 */

const PREFIX = "🏭 **factory:** ";
const PR = "https://github.com/o/r/pull/77";
const OLD_PR = "https://github.com/o/r/pull/70";

function methodOf(args) {
  const x = args.indexOf("-X");
  if (x >= 0)
    return args[x + 1].toUpperCase();
  return args.includes("-f") || args.includes("-F") ? "POST" : "GET";
}

function fieldOf(args, name) {
  const field = args.find((a, i) => i > 0 && args[i - 1] === "-f" && a.startsWith(`${name}=`));
  return field?.slice(name.length + 1);
}

function fakeGh(options) {
  const issues = new Map(options.issues.map((i) => [i.number, { ...i }]));
  const setupState = new Map(options.issues.map((i) => [i.number, i.state]));
  const comments = new Map(Object.entries(options.comments ?? {}).map(([n, bodies]) => [
    Number(n),
    bodies.map((body) => ({ body })),
  ]));
  const calls = [];

  const toJson = (issue, state = issue.state) => ({
    id: 1000 + issue.number,
    number: issue.number,
    title: issue.title,
    state,
    html_url: `https://github.com/o/r/issues/${issue.number}`,
    labels: [],
    parent_issue_url: issue.parent ? `https://api.github.com/repos/o/r/issues/${issue.parent}` : null,
  });

  const run = async (args, opts = {}) => {
    expect(args[0]).toBe("api");
    expect(args[1].startsWith("repos/o/r/")).toBe(true);
    const rest = args.slice(2);
    const method = methodOf(rest);
    const path = args[1].slice("repos/o/r/".length);
    calls.push({ method, path, args: rest, idempotent: opts.idempotent });

    const failure = options.failures?.[`${method} ${path}`];
    if (failure)
      throw Object.assign(new Error(`gh failed`), { stderr: failure });

    const bare = path.split("?")[0];
    const match = bare.match(/^issues\/(\d+)(?:\/(.*))?$/);
    if (!match)
      throw new Error(`unexpected path ${path}`);
    const n = Number(match[1]);
    const sub = match[2];
    const issue = issues.get(n);
    if (!issue)
      throw Object.assign(new Error("not found"), { stderr: "HTTP 404: Not Found" });

    if (sub === undefined && method === "GET")
      return JSON.stringify(toJson(issue));
    if (sub === undefined && method === "PATCH") {
      issue.state = fieldOf(rest, "state") === "closed" ? "closed" : issue.state;
      return JSON.stringify(toJson(issue));
    }
    if (sub?.startsWith("labels/") && method === "DELETE")
      return "";
    if (sub === "comments" && method === "GET")
      return JSON.stringify(comments.get(n) ?? []);
    if (sub === "comments" && method === "POST") {
      const created = { body: fieldOf(rest, "body") ?? "" };
      comments.set(n, [...(comments.get(n) ?? []), created]);
      return JSON.stringify(created);
    }
    if (sub === "sub_issues" && method === "GET") {
      const children = (options.subIssues?.[n] ?? []).map((c) => {
        const child = issues.get(c);
        if (!child)
          throw new Error(`unknown child ${c}`);
        return options.staleSubIssues ? toJson(child, setupState.get(c)) : toJson(child);
      });
      return JSON.stringify(children);
    }
    throw new Error(`unexpected call ${method} ${path}`);
  };

  const tracker = createTracker({ run, repo: "o/r", sleep: async () => { } });
  const writes = () => calls.filter((c) => c.method !== "GET");
  const posts = (n) => calls.filter((c) => c.method === "POST" && c.path === `issues/${n}/comments`);
  const patches = (n) => calls.filter((c) => c.method === "PATCH" && c.path === `issues/${n}`);
  return { tracker, calls, comments, writes, posts, patches };
}

const releaseComment = (n, url) => `${PREFIX}merged into \`main\` by ${url}.`;

const closeFields = ["-X", "PATCH", "-f", "state=closed", "-f", "state_reason=completed"];

describe("tracker release closes the issue (AC1)", () => {
  it("clears factory labels, posts one comment naming the PR, then closes as completed", async () => {
    const gh = fakeGh({ issues: [{ number: 12, title: "Task", state: "open" }] });

    await expect(gh.tracker.release("12", { pr: PR })).resolves.toBeUndefined();

    const deletes = gh.calls.filter((c) => c.method === "DELETE").map((c) => c.path);
    expect(deletes).toEqual([
      "issues/12/labels/factory%3Ain-progress",
      "issues/12/labels/factory%3Aneeds-human",
    ]);

    const posts = gh.posts(12);
    expect(posts).toHaveLength(1);
    expect(posts[0].idempotent).toBe(false);
    const body = gh.comments.get(12)?.[0].body ?? "";
    expect(body.startsWith(PREFIX)).toBe(true);
    expect(body).toContain(PR);

    const patches = gh.patches(12);
    expect(patches).toHaveLength(1);
    expect(patches[0].args).toEqual(closeFields);
    expect(patches[0].idempotent).toBe(true);
    expect(gh.calls.indexOf(patches[0])).toBeGreaterThan(gh.calls.indexOf(posts[0]));

    expect(gh.calls.some((c) => c.path.includes("sub_issues"))).toBe(false);
    expect(gh.calls.filter((c) => c.path !== "issues/12" && !c.path.startsWith("issues/12/"))).toEqual([]);
  });
});

describe("tracker release without a PR, or with a bad one (AC2)", () => {
  it("says the PR is unknown and still closes the issue", async () => {
    const gh = fakeGh({ issues: [{ number: 12, title: "Task", state: "open" }] });

    await gh.tracker.release("12");

    const body = gh.comments.get(12)?.[0].body ?? "";
    expect(body.startsWith(PREFIX)).toBe(true);
    expect(body).toContain("PR unknown");
    expect(body).not.toContain("https://");
    expect(gh.patches(12)).toHaveLength(1);
  });

  it.each(["not-a-url", "https://github.com/o/r/issues/77", "http://github.com/o/r/pull/77", ""])("throws for %j before any write", async (pr) => {
    const gh = fakeGh({ issues: [{ number: 12, title: "Task", state: "open" }] });

    await expect(gh.tracker.release("12", { pr })).rejects.toThrow(`invalid PR url: ${pr}`);
    expect(gh.writes()).toEqual([]);
  });
});

describe("tracker release is idempotent (AC3)", () => {
  it("does not comment on or re-close an issue that is already closed", async () => {
    const gh = fakeGh({ issues: [{ number: 12, title: "Task", state: "closed" }] });

    await expect(gh.tracker.release("12", { pr: PR })).resolves.toBeUndefined();

    expect(gh.posts(12)).toEqual([]);
    expect(gh.patches(12)).toEqual([]);
  });

  it("does not post a second release comment, but still closes the issue", async () => {
    const gh = fakeGh({
      issues: [{ number: 12, title: "Task", state: "open" }],
      comments: { 12: [releaseComment(12, PR)] },
    });

    await gh.tracker.release("12", { pr: PR });

    expect(gh.posts(12)).toEqual([]);
    expect(gh.patches(12)).toHaveLength(1);
    expect(gh.patches(12)[0].args).toEqual(closeFields);
  });
});

describe("tracker release closes the epic after its last child (AC4)", () => {
  it("comments on the epic with each child and its PR, then closes it", async () => {
    const gh = fakeGh({
      issues: [
        { number: 10, title: "Epic", state: "open" },
        { number: 11, title: "First", state: "closed", parent: 10 },
        { number: 12, title: "Second", state: "open", parent: 10 },
        { number: 13, title: "Third", state: "closed", parent: 10 },
      ],
      subIssues: { 10: [11, 12, 13] },
      comments: {
        11: [releaseComment(11, "https://github.com/o/r/pull/1"), releaseComment(11, OLD_PR), "plain note"],
        13: ["human comment without a PR"],
      },
      staleSubIssues: true,
    });

    await gh.tracker.release("12", { pr: PR });

    const posts = gh.posts(10);
    expect(posts).toHaveLength(1);
    const body = gh.comments.get(10)?.[0].body ?? "";
    expect(body).toBe(`${PREFIX}all sub-issues are closed, so closing this epic.\n\n` +
      `- #11 First: ${OLD_PR}\n` +
      `- #12 Second: ${PR}\n` +
      `- #13 Third (no PR)`);

    const patches = gh.patches(10);
    expect(patches).toHaveLength(1);
    expect(patches[0].args).toEqual(closeFields);
    expect(patches[0].idempotent).toBe(true);
    expect(gh.calls.indexOf(patches[0])).toBeGreaterThan(gh.calls.indexOf(posts[0]));
    expect(gh.patches(12)).toHaveLength(1);
  });
});

describe("tracker release leaves the epic alone until the last child (AC5)", () => {
  const family = (epicState, siblingState) => [
    { number: 10, title: "Epic", state: epicState },
    { number: 12, title: "Second", state: "open", parent: 10 },
    { number: 13, title: "Third", state: siblingState, parent: 10 },
  ];

  it("closes the child but not the epic while a sibling is open", async () => {
    const gh = fakeGh({ issues: family("open", "open"), subIssues: { 10: [12, 13] } });

    await gh.tracker.release("12", { pr: PR });

    expect(gh.patches(12)).toHaveLength(1);
    expect(gh.writes().filter((c) => c.path.startsWith("issues/10"))).toEqual([]);
  });

  it("sends no write to an epic that is already closed", async () => {
    const gh = fakeGh({ issues: family("closed", "closed"), subIssues: { 10: [12, 13] } });

    await gh.tracker.release("12", { pr: PR });

    expect(gh.patches(12)).toHaveLength(1);
    expect(gh.writes().filter((c) => c.path.startsWith("issues/10"))).toEqual([]);
  });

  it("does not post a second epic comment, but still closes the epic", async () => {
    const gh = fakeGh({
      issues: family("open", "closed"),
      subIssues: { 10: [12, 13] },
      comments: { 10: [`${PREFIX}all sub-issues are closed, so closing this epic.\n\n- #12 Second (no PR)`] },
    });

    await gh.tracker.release("12", { pr: PR });

    expect(gh.posts(10)).toEqual([]);
    expect(gh.patches(10)).toHaveLength(1);
    expect(gh.patches(10)[0].args).toEqual(closeFields);
  });

  it("finishes the epic on a retry after the child was already closed", async () => {
    const gh = fakeGh({
      issues: [
        { number: 10, title: "Epic", state: "open" },
        { number: 12, title: "Second", state: "closed", parent: 10 },
      ],
      subIssues: { 10: [12] },
      comments: { 12: [releaseComment(12, PR)] },
    });

    await gh.tracker.release("12", { pr: PR });

    expect(gh.patches(12)).toEqual([]);
    expect(gh.posts(10)).toHaveLength(1);
    expect(gh.patches(10)).toHaveLength(1);
  });
});

describe("tracker release reports an epic failure (AC6)", () => {
  it("names the child, the epic and the gh reason, and never reopens the child", async () => {
    const reason = "HTTP 403: Resource not accessible by integration";
    const gh = fakeGh({
      issues: [
        { number: 10, title: "Epic", state: "open" },
        { number: 12, title: "Second", state: "open", parent: 10 },
      ],
      subIssues: { 10: [12] },
      failures: { "PATCH issues/10": reason },
    });

    const err = await gh.tracker.release("12", { pr: PR }).then(() => null, (e) => e);

    expect(err).toBeInstanceOf(Error);
    const message = err instanceof Error ? err.message : "";
    expect(message).toContain("#12");
    expect(message).toContain("#10");
    expect(message).toContain(reason);
    expect(gh.patches(12)).toHaveLength(1);
    expect(gh.patches(12).every((c) => c.args.includes("state=closed"))).toBe(true);
    expect(gh.calls.some((c) => c.args.includes("state=open"))).toBe(false);
  });
});

describe("parseReleaseArgs (AC7)", () => {
  it("reads the id and the --pr url", () => {
    expect(parseReleaseArgs(["12", "--pr", PR])).toEqual({ id: "12", pr: PR });
  });

  it("leaves pr undefined when --pr is not given", () => {
    expect(parseReleaseArgs(["12"])).toEqual({ id: "12", pr: undefined });
  });

  it.each([[["12", "--pr"]], [[]], [["12", "--bogus", PR]]])("throws the usage text for %j", (args) => {
    expect(() => parseReleaseArgs(args)).toThrow("release <id> [--pr <url>]");
  });
});
