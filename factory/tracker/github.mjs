// GitHub Issues implementation of the factory tracker interface (see index.mjs).
// Talks to GitHub only through the `gh` CLI (execFile, no shell), so auth comes
// from `gh auth login` and arguments are never shell-interpreted.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const exec = promisify(execFile);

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

// Connection-level failures (request never reached GitHub) are safe to retry.
const TRANSIENT = /TLS handshake|ECONNRESET|ETIMEDOUT|connection reset|i\/o timeout|unexpected EOF|HTTP 50[234]/i;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function ghRunner(args, { retries = 3 } = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const { stdout } = await exec('gh', args, { maxBuffer: 20 * 1024 * 1024, windowsHide: true });
      return stdout;
    } catch (err) {
      if (attempt >= retries || !TRANSIENT.test(`${err.stderr ?? ''} ${err.message}`)) throw err;
      await sleep(1000 * 2 ** attempt);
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

export function createTracker({ run = ghRunner, repo } = {}) {
  let repoName = repo;
  const repoPath = async () => {
    repoName ??= (await run(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'])).trim();
    return `repos/${repoName}`;
  };
  const api = async (path, args = []) => {
    const out = await run(['api', `${await repoPath()}/${path}`, ...args]);
    return out.trim() ? JSON.parse(out) : null;
  };
  const addLabel = (n, label) => api(`issues/${n}/labels`, ['-X', 'POST', '-f', `labels[]=${label}`]);
  const removeLabel = (n, label) =>
    api(`issues/${n}/labels/${encodeURIComponent(label)}`, ['-X', 'DELETE']).catch(() => null);
  const comment = (n, text) => api(`issues/${n}/comments`, ['-X', 'POST', '-f', `body=${COMMENT_PREFIX}${text}`]);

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
    async release(id) {
      await removeLabel(id, LABELS.inProgress);
      await removeLabel(id, LABELS.needsHuman);
    },
    comment,

    async createChild(parentId, title, body) {
      const child = await api('issues', ['-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`, '-f', `labels[]=${LABELS.queue}`]);
      await api(`issues/${parentId}/sub_issues`, ['-X', 'POST', '-F', `sub_issue_id=${child.id}`]);
      return toTask(child);
    },
    async block(id, blockerId) {
      const blocker = await api(`issues/${blockerId}`);
      await api(`issues/${id}/dependencies/blocked_by`, ['-X', 'POST', '-F', `issue_id=${blocker.id}`]);
    },
    /** New top-level issue. kind: 'feature' (queued), 'epic' (for /factory plan), 'self' (infra, not queued). */
    async create(title, body, kind = 'feature') {
      const labels = { feature: [LABELS.queue], epic: [LABELS.epic], self: [LABELS.self] }[kind];
      if (!labels) throw new Error(`unknown issue kind: ${kind}`);
      const fields = labels.flatMap((l) => ['-f', `labels[]=${l}`]);
      return toTask(await api('issues', ['-X', 'POST', '-f', `title=${title}`, '-f', `body=${body}`, ...fields]));
    },

    async children(id) {
      return (await api(`issues/${id}/sub_issues`)).map(toTask);
    },
  };
}
