import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createTracker, isReady, toTask, LABELS } from '../factory/tracker/github.mjs';
import { toMarkdown } from '../factory/tracker/index.mjs';
import { assertBranch, prBody } from '../factory/pr.mjs';

const issue = (over = {}) => ({
  number: 7, id: 7007, title: 'T', html_url: 'https://github.com/o/r/issues/7', state: 'open',
  labels: [{ name: 'factory' }], issue_dependencies_summary: { blocked_by: 0 }, sub_issues_summary: { total: 0 },
  ...over,
});

/** Fake `gh` runner: records calls, answers by matching the api path. */
function fakeGh(routes) {
  const calls = [];
  const run = async (args) => {
    calls.push(args);
    const path = args[1] ?? '';
    for (const [pattern, reply] of routes) {
      if (pattern.test(path)) return JSON.stringify(typeof reply === 'function' ? reply(args) : reply);
    }
    return '';
  };
  return { run, calls };
}

test('isReady: queued open issue with no blockers is ready', () => {
  assert.equal(isReady(issue()), true);
});

test('isReady: rejects PRs, closed, unlabelled, factory-state, blocked and epic issues', () => {
  assert.equal(isReady(issue({ pull_request: {} })), false);
  assert.equal(isReady(issue({ state: 'closed' })), false);
  assert.equal(isReady(issue({ labels: [] })), false);
  for (const l of [LABELS.inProgress, LABELS.needsHuman, LABELS.needsInfo, LABELS.epic]) {
    assert.equal(isReady(issue({ labels: ['factory', l] })), false, l);
  }
  assert.equal(isReady(issue({ issue_dependencies_summary: { blocked_by: 1 } })), false);
  assert.equal(isReady(issue({ sub_issues_summary: { total: 3 } })), false);
});

test('toTask extracts parent number from parent_issue_url', () => {
  const t = toTask(issue({ parent_issue_url: 'https://api.github.com/repos/o/r/issues/2' }));
  assert.equal(t.parent, 2);
  assert.equal(t.id, '7');
});

test('ready() filters and sorts oldest first', async () => {
  const { run } = fakeGh([[/issues\?state=open/, [
    issue({ number: 9 }), issue({ number: 3 }), issue({ number: 5, issue_dependencies_summary: { blocked_by: 2 } }),
  ]]]);
  const ready = await createTracker({ run, repo: 'o/r' }).ready();
  assert.deepEqual(ready.map((t) => t.number), [3, 9]);
});

test('needsHuman swaps labels and comments with the factory prefix', async () => {
  const { run, calls } = fakeGh([]);
  await createTracker({ run, repo: 'o/r' }).needsHuman('7', 'risky');
  const flat = calls.map((c) => c.join(' '));
  assert.ok(flat.some((c) => c.includes('issues/7/labels/factory%3Ain-progress') && c.includes('DELETE')));
  assert.ok(flat.some((c) => c.includes('labels[]=factory:needs-human')));
  assert.ok(flat.some((c) => c.includes('body=🏭 **factory:** needs a human. risky')));
});

test('createChild queues the issue and attaches it by internal id, not number', async () => {
  const { run, calls } = fakeGh([[/\/issues$/, { ...issue({ number: 12, id: 99912 }) }]]);
  const t = await createTracker({ run, repo: 'o/r' }).createChild('2', 'Step', 'body');
  assert.equal(t.number, 12);
  const attach = calls.find((c) => c[1].endsWith('issues/2/sub_issues'));
  assert.ok(attach.includes('sub_issue_id=99912'));
});

test('block posts the blocker internal id', async () => {
  const { run, calls } = fakeGh([[/issues\/3$/, issue({ number: 3, id: 333 })]]);
  await createTracker({ run, repo: 'o/r' }).block('4', '3');
  const post = calls.find((c) => c[1].endsWith('issues/4/dependencies/blocked_by'));
  assert.ok(post.includes('issue_id=333'));
});

test('create labels by kind: feature queued, epic and self not queued', async () => {
  for (const [kind, label] of [['feature', 'factory'], ['epic', 'factory:epic'], ['self', 'factory:self']]) {
    const { run, calls } = fakeGh([[/\/issues$/, issue({ number: 20 })]]);
    const t = await createTracker({ run, repo: 'o/r' }).create('Title', 'Body', kind);
    assert.equal(t.number, 20);
    const args = calls[0];
    assert.ok(args.includes(`labels[]=${label}`), kind);
    assert.equal(args.filter((a) => a.startsWith('labels[]=')).length, 1, kind);
  }
  await assert.rejects(() => createTracker({ run: async () => '{}', repo: 'o/r' }).create('T', 'B', 'nope'), /unknown issue kind/);
});

test('toMarkdown includes blockers, parent epic context and comments', () => {
  const md = toMarkdown({
    ...toTask(issue()), body: 'Do X', blockedBy: [{ number: 3, state: 'closed' }], children: [],
    parentIssue: { number: 2, title: 'Epic', body: 'Constraint: no deps' }, comments: [{ author: 'me', body: 'answer' }],
  });
  assert.match(md, /Blocked by: #3 \(closed\)/);
  assert.match(md, /Constraint: no deps/);
  assert.match(md, /@me/);
});

test('pr helpers: branch guard and Closes line', () => {
  assert.equal(assertBranch('factory/004-search-notes'), 'factory/004-search-notes');
  for (const bad of ['main', 'factory/../main', 'factory/1-x', 'feature/004-x']) {
    assert.throws(() => assertBranch(bad), /refusing/);
  }
  assert.match(prBody(12, 'Spec'), /^Closes #12\n/);
});
