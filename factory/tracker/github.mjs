// GitHub Issues implementation of the factory tracker interface (see index.mjs).
// Talks to GitHub only through the `gh` CLI (execFile, no shell), so auth comes
// from `gh auth login` and arguments are never shell-interpreted.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { BASE_BRANCH } from '../config.mjs';

const execFileAsync = promisify(execFile);

export const LABELS = Object.freeze({
  queue: 'factory',
  epic: 'factory:epic',
  self: 'factory:self',
  inProgress: 'factory:in-progress',
  needsHuman: 'factory:needs-human',
  needsInfo: 'factory:needs-info',
});
const STATE_LABELS = [LABELS.inProgress, LABELS.needsHuman, LABELS.needsInfo];
const COMMENT_PREFIX = '🏭 **factory:** ';

// Release and epic-close comment text. The markers find an earlier comment, so a
// retried release neither posts twice nor loses the PR a child was merged by.
const RELEASE_MARKER = `merged into \`${BASE_BRANCH}\` `;
const EPIC_MARKER = 'all sub-issues are closed';
const PR_URL = /^https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+$/;
const RELEASED_BY = /merged into `[^`]+` by (https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/pull\/\d+)/;
const releaseText = (n, pr) =>
  `${RELEASE_MARKER}${pr ? `by ${pr}` : '(PR unknown)'}.`;
const epicText = (lines) => `${EPIC_MARKER}, so closing this epic.\n\n${lines.join('\n')}`;

// `gh` failure classes:
//   connect   - the request never left (dial, DNS, TLS handshake): always safe to retry.
//   ambiguous - the connection dropped mid-request, or GitHub's edge answered 502/503/504:
//               the write may already have been applied, so only idempotent calls retry.
//   other     - a real answer from GitHub (4xx), auth, missing binary: never retry.
// Go's net/http (gh is a Go binary) prefixes dial-phase errors with these markers.
const CONNECT = /dial tcp|connectex:|\blookup \S+(:| on )|no such host|TLS handshake|connection refused/i;
const AMBIGUOUS = /wsarecv|wsasend|forcibly closed|connection reset|ECONNRESET|broken pipe|unexpected EOF|i\/o timeout|Client\.Timeout exceeded|ETIMEDOUT/i;
const HTTP_STATUS = /\bHTTP (\d{3})\b/;
const RETRYABLE_HTTP = new Set(['502', '503', '504']);
const CONNECT_CODES = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);
const AMBIGUOUS_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'EPIPE', 'ECONNABORTED']);

/**
 * Classify a failed `gh` call as 'connect' | 'ambiguous' | 'other'.
 * Reads err.stderr only: for execFile, err.message starts with the full command
 * line, which can contain user text (an issue or comment body).
 */
export function classifyGhError(err) {
  const stderr = String(err?.stderr ?? '').trim();
  if (!stderr) {
    const code = err?.code;
    if (CONNECT_CODES.has(code)) return 'connect';
    if (AMBIGUOUS_CODES.has(code)) return 'ambiguous';
    return 'other';
  }
  // An HTTP status means GitHub answered, so the connection itself was fine.
  const status = stderr.match(HTTP_STATUS)?.[1];
  if (status) return RETRYABLE_HTTP.has(status) ? 'ambiguous' : 'other';
  if (CONNECT.test(stderr)) return 'connect';
  if (AMBIGUOUS.test(stderr)) return 'ambiguous';
  return 'other';
}

const defaultSleep = (ms) => new Promise((r) => setTimeout(r, ms));
const backoffMs = (attempt) => 1000 * 2 ** attempt;

async function execGh(args) {
  const { stdout } = await execFileAsync('gh', args, { maxBuffer: 20 * 1024 * 1024, windowsHide: true });
  return stdout;
}

/**
 * Run `gh` and resolve to stdout. Connect errors always retry; ambiguous errors
 * retry only when the caller says the call is idempotent; anything else throws.
 * The original error object is rethrown, so err.stderr is kept.
 */
export async function ghRunner(args, { retries = 3, idempotent = false, exec = execGh, sleep = defaultSleep } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await exec(args);
    } catch (err) {
      const kind = classifyGhError(err);
      const retryable = kind === 'connect' || (kind === 'ambiguous' && idempotent);
      if (attempt >= retries || !retryable) throw err;
      await sleep(backoffMs(attempt));
    }
  }
}

export function labelsOf(issue) {
  return (issue.labels ?? []).map((l) => (typeof l === 'string' ? l : l.name));
}

function parentNumber(issue) {
  const url = issue.parent_issue_url;
  return url ? Number(url.split('/').pop()) : null;
}

/** Buildable now: queued, open, not a PR, not an epic, no factory state, no open blockers. */
export function isReady(issue) {
  const labels = labelsOf(issue);
  return !issue.pull_request
    && issue.state === 'open'
    && labels.includes(LABELS.queue)
    && !labels.includes(LABELS.epic)
    && !labels.some((l) => STATE_LABELS.includes(l))
    && (issue.issue_dependencies_summary?.blocked_by ?? 0) === 0
    && (issue.sub_issues_summary?.total ?? 0) === 0;
}

export function toTask(issue) {
  return {
    id: String(issue.number),
    number: issue.number,
    title: issue.title,
    url: issue.html_url,
    state: issue.state,
    labels: labelsOf(issue),
    parent: parentNumber(issue),
    openBlockers: issue.issue_dependencies_summary?.blocked_by ?? 0,
  };
}

// Non-idempotent creates (issue, comment) are sent at most this many times.
const MAX_CREATE_POSTS = 3;
// Sub-issue link POSTs are sent at most this many times by the tracker.
const MAX_LINK_POSTS = 2;
// A created resource found by lookup must be no older than this before the first
// POST, which allows for clock skew while ignoring old issues with the same title.
const LOOKUP_WINDOW_MS = 5 * 60 * 1000;

/**
 * `gh api` sends POST when -f/-F fields are given without -X, so "no -X" is not GET.
 * Idempotent: GET or DELETE, or no fields and no -X.
 */
function isIdempotentRequest(args) {
  const method = args.includes('-X') ? args[args.indexOf('-X') + 1]?.toUpperCase() : null;
  if (method) return method === 'GET' || method === 'DELETE';
  return !args.includes('-f') && !args.includes('-F');
}

function errorReason(err) {
  return String(err?.stderr ?? '').trim() || err?.message || String(err);
}

export function createTracker({ run = ghRunner, repo, sleep = defaultSleep } = {}) {
  let repoName = repo;
  const repoPath = async () => {
    repoName ??= (await run(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { idempotent: true })).trim();
    return `repos/${repoName}`;
  };
  const api = async (path, args = [], { idempotent = isIdempotentRequest(args) } = {}) => {
    const out = await run(['api', `${await repoPath()}/${path}`, ...args], { idempotent });
    return out.trim() ? JSON.parse(out) : null;
  };
  const addLabel = (n, label) => api(`issues/${n}/labels`, ['-X', 'POST', '-f', `labels[]=${label}`], { idempotent: true });
  const removeLabel = (n, label) =>
    api(`issues/${n}/labels/${encodeURIComponent(label)}`, ['-X', 'DELETE']).catch(() => null);

  /**
   * Send a non-idempotent POST. On an ambiguous failure the write may have landed,
   * so look it up before sending again. At most MAX_CREATE_POSTS POSTs, and a
   * lookup follows every ambiguous failure (including the last) before throwing.
   */
  const postOnce = async (send, lookup) => {
    const startedAt = Date.now();
    for (let attempt = 1; ; attempt++) {
      try {
        return await send();
      } catch (err) {
        if (classifyGhError(err) !== 'ambiguous') throw err;
        const found = await lookup(startedAt);
        if (found) return found;
        if (attempt >= MAX_CREATE_POSTS) throw err;
        await sleep(backoffMs(attempt - 1));
      }
    }
  };

  const comment = (n, text) => {
    const body = `${COMMENT_PREFIX}${text}`;
    const findComment = async (startedAt) => {
      const since = new Date(startedAt - LOOKUP_WINDOW_MS).toISOString();
      const recent = (await api(`issues/${n}/comments?since=${encodeURIComponent(since)}&per_page=100`)) ?? [];
      const latest = recent.filter((c) => String(c.body ?? '').startsWith(COMMENT_PREFIX)).at(-1);
      return latest?.body === body ? latest : null;
    };
    return postOnce(() => api(`issues/${n}/comments`, ['-X', 'POST', '-f', `body=${body}`], { idempotent: false }), findComment);
  };

  const factoryComments = async (n, marker) =>
    ((await api(`issues/${n}/comments?per_page=100`)) ?? [])
      .map((c) => String(c.body ?? ''))
      .filter((body) => body.startsWith(`${COMMENT_PREFIX}${marker}`));
  /** The PR named by the newest release comment on n, or null. */
  const releasedBy = async (n) =>
    (await factoryComments(n, RELEASE_MARKER)).map((body) => body.match(RELEASED_BY)?.[1]).filter(Boolean).at(-1) ?? null;
  // PATCH is not idempotent by method, but closing a closed issue changes nothing.
  const closeIssue = (n) =>
    api(`issues/${n}`, ['-X', 'PATCH', '-f', 'state=closed', '-f', 'state_reason=completed'], { idempotent: true });

  /** Close parentId once no child but the released one is open, listing each child's PR. */
  const closeEpicIfDone = async (parentId, releasedId, pr) => {
    const epic = await api(`issues/${parentId}`);
    if (epic.state !== 'open') return;
    const subs = (await api(`issues/${parentId}/sub_issues?per_page=100`)) ?? [];
    // The sub-issue list can lag behind the close just sent, so the released child counts as closed.
    if (subs.some((c) => c.state === 'open' && String(c.number) !== String(releasedId))) return;
    const lines = await Promise.all(subs.map(async (c) => {
      const url = String(c.number) === String(releasedId) ? pr ?? await releasedBy(c.number) : await releasedBy(c.number);
      return url ? `- #${c.number} ${c.title}: ${url}` : `- #${c.number} ${c.title} (no PR)`;
    }));
    if (!(await factoryComments(parentId, EPIC_MARKER)).length) await comment(parentId, epicText(lines));
    await closeIssue(parentId);
  };

  /** Create an issue without duplicating it. Returns { issue, linked } (linked: found under parentId). */
  const createIssue = async ({ title, body, labels, parentId }) => {
    const fields = labels.flatMap((l) => ['-f', `labels[]=${l}`]);
    const isMatch = (startedAt) => (issue) => !issue.pull_request
      && String(issue.title ?? '').trim() === title.trim()
      && Date.parse(issue.created_at) >= startedAt - LOOKUP_WINDOW_MS;
    const findIssue = async (startedAt) => {
      if (parentId) {
        const linked = ((await api(`issues/${parentId}/sub_issues`)) ?? []).find(isMatch(startedAt));
        if (linked) return { issue: linked, linked: true };
      }
      const recentPath = `issues?state=all&labels=${encodeURIComponent(labels[0])}&sort=created&direction=desc&per_page=30`;
      const recent = ((await api(recentPath)) ?? []).find(isMatch(startedAt));
      return recent ? { issue: recent, linked: false } : null;
    };
    const send = async () => ({
      issue: await api('issues', ['-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`, ...fields], { idempotent: false }),
      linked: false,
    });
    return postOnce(send, findIssue);
  };

  const isAttached = async (parentId, child) => {
    try {
      return ((await api(`issues/${parentId}/sub_issues`)) ?? []).some((i) => i.id === child.id);
    } catch {
      return false;
    }
  };

  /** Link child under parentId. Checks the parent before re-sending; names both numbers on failure. */
  const attachChild = async (parentId, child) => {
    for (let attempt = 1; ; attempt++) {
      try {
        await api(`issues/${parentId}/sub_issues`, ['-X', 'POST', '-F', `sub_issue_id=${child.id}`], { idempotent: true });
        return;
      } catch (err) {
        if (await isAttached(parentId, child)) return;
        if (attempt >= MAX_LINK_POSTS || classifyGhError(err) === 'other') {
          throw new Error(`created #${child.number} but could not attach it to #${parentId}: ${errorReason(err)}`, { cause: err });
        }
        await sleep(backoffMs(attempt - 1));
      }
    }
  };

  return {
    async ready() {
      const issues = await api(`issues?state=open&labels=${encodeURIComponent(LABELS.queue)}&per_page=100`);
      return issues.filter(isReady).sort((a, b) => a.number - b.number).map(toTask);
    },

    async get(id) {
      const issue = await api(`issues/${id}`);
      const [blockedBy, children, comments] = await Promise.all([
        api(`issues/${id}/dependencies/blocked_by`),
        api(`issues/${id}/sub_issues`),
        api(`issues/${id}/comments?per_page=100`),
      ]);
      const parentId = parentNumber(issue);
      const parent = parentId ? await api(`issues/${parentId}`) : null;
      return {
        ...toTask(issue),
        body: issue.body ?? '',
        blockedBy: blockedBy.map((b) => ({ number: b.number, title: b.title, state: b.state })),
        children: children.map(toTask),
        parentIssue: parent && { number: parent.number, title: parent.title, body: parent.body ?? '' },
        comments: comments.slice(-10).map((c) => ({ author: c.user?.login, body: c.body })),
      };
    },

    async start(id) {
      await removeLabel(id, LABELS.needsInfo);
      await addLabel(id, LABELS.inProgress);
      await comment(id, 'picked up. Progress: run `npm run factory:dashboard`.');
    },
    async needsHuman(id, reason) {
      await removeLabel(id, LABELS.inProgress);
      await addLabel(id, LABELS.needsHuman);
      await comment(id, `needs a human. ${reason}`);
    },
    async needsInfo(id, question) {
      await removeLabel(id, LABELS.inProgress);
      await addLabel(id, LABELS.needsInfo);
      await comment(id, `needs more detail before building:\n\n${question}\n\nReply here, then remove the \`${LABELS.needsInfo}\` label to re-queue.`);
    },
    async reject(id, reason) {
      await removeLabel(id, LABELS.inProgress);
      await removeLabel(id, LABELS.queue);
      await comment(id, `declined. ${reason}`);
    },
    /**
     * After a merge into the base branch: clear factory state, close the issue as done with a
     * comment naming the PR, and close the direct parent once its last child closes.
     * "Closes #n" only fires on the default branch and only for one issue, hence the explicit close.
     * Every step checks first, so a retry after a failure finishes the job.
     */
    async release(id, { pr } = {}) {
      if (pr !== undefined && !(typeof pr === 'string' && PR_URL.test(pr))) throw new Error(`invalid PR url: ${pr}`);
      await removeLabel(id, LABELS.inProgress);
      await removeLabel(id, LABELS.needsHuman);
      const issue = await api(`issues/${id}`);
      if (issue.state === 'open') {
        if (!(await factoryComments(id, RELEASE_MARKER)).length) await comment(id, releaseText(id, pr));
        await closeIssue(id);
      }
      const parentId = parentNumber(issue);
      if (!parentId) return;
      try {
        await closeEpicIfDone(parentId, id, pr);
      } catch (err) {
        throw new Error(`closed #${id} but could not close epic #${parentId}: ${errorReason(err)}`, { cause: err });
      }
    },
    comment,

    async createChild(parentId, title, body) {
      const { issue: child, linked } = await createIssue({ title, body, labels: [LABELS.queue], parentId });
      if (!linked) await attachChild(parentId, child);
      return toTask(child);
    },
    async block(id, blockerId) {
      const blocker = await api(`issues/${blockerId}`);
      await api(`issues/${id}/dependencies/blocked_by`, ['-X', 'POST', '-F', `issue_id=${blocker.id}`], { idempotent: true });
    },
    /** New top-level issue. kind: 'feature' (queued), 'epic' (for /factory plan), 'self' (infra, not queued). */
    async create(title, body, kind = 'feature') {
      const labels = { feature: [LABELS.queue], epic: [LABELS.epic], self: [LABELS.self] }[kind];
      if (!labels) throw new Error(`unknown issue kind: ${kind}`);
      return toTask((await createIssue({ title, body, labels })).issue);
    },

    async children(id) {
      return (await api(`issues/${id}/sub_issues`)).map(toTask);
    },
  };
}
