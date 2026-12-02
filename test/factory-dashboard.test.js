import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { updateBoardEpic } from '../factory/epic.mjs';
import { chipStatus, epicsStripHtml, esc } from '../factory/dashboard-epics.mjs';
import { createDashboardServer } from '../factory/serve.mjs';

const EPIC_CLI = fileURLToPath(new URL('../factory/epic.mjs', import.meta.url));
const EPICS_MODULE = fileURLToPath(new URL('../factory/dashboard-epics.mjs', import.meta.url));
const SKILL_MD = new URL('../.claude/skills/factory/SKILL.md', import.meta.url);
const DASHBOARD_HTML = new URL('../factory/dashboard.html', import.meta.url);

const NOW = '2026-12-02T10:00:00.000Z';
const now = () => NOW;
const planMd = (plan) => `# Plan\n\nProse.\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;
const task = (key, blockedBy = []) => ({ key, title: `Title ${key}`, body: `Body ${key}`, blockedBy });
const XSS = '<img src=x onerror=alert(1)>';

/** Temp fixture: an epic dir (optional epic.md / plan.md / filed.json) and a board file path. */
async function fixture({ epicMd, plan, filed, board } = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-dash-'));
  const dir = join(root, 'epic');
  await mkdir(dir);
  if (epicMd !== undefined) await writeFile(join(dir, 'epic.md'), epicMd);
  if (plan !== undefined) await writeFile(join(dir, 'plan.md'), typeof plan === 'string' ? plan : planMd(plan));
  if (filed !== undefined) await writeFile(join(dir, 'filed.json'), JSON.stringify(filed));
  const boardFile = join(root, 'board.json');
  if (board !== undefined) await writeFile(boardFile, typeof board === 'string' ? board : JSON.stringify(board, null, 2));
  return { dir, boardFile };
}
const readBoard = async (file) => JSON.parse(await readFile(file, 'utf8'));

// ---------- AC1: board helper ----------

describe('updateBoardEpic', () => {
  test('planning writes an entry with tasks: [] and creates a missing board', async () => {
    const { dir, boardFile } = await fixture({ epicMd: '# #7 Epics strip\n\nBody\n' });
    await updateBoardEpic(7, 'planning', { boardFile, dir, now });
    const raw = await readFile(boardFile, 'utf8');
    assert.deepEqual(JSON.parse(raw), {
      jobs: [],
      epics: [{ number: 7, title: 'Epics strip', stage: 'planning', tasks: [], updated: NOW }],
    });
    assert.equal(raw, `${JSON.stringify(JSON.parse(raw), null, 2)}\n`, '2-space JSON with trailing newline');
  });

  test('planning ignores an existing plan.md', async () => {
    const { dir, boardFile } = await fixture({ epicMd: '# #7 E\n', plan: { tasks: [task('t1')] } });
    await updateBoardEpic('7', 'planning', { boardFile, dir, now });
    assert.deepEqual((await readBoard(boardFile)).epics[0].tasks, []);
  });

  test('awaiting-approval takes plan tasks in plan order with number null and only external refs', async () => {
    const plan = { epic: 7, tasks: [task('t2', ['#5']), task('t1'), task('t3', ['t1', '#12', 't2'])] };
    const { dir, boardFile } = await fixture({ epicMd: '# #7 E\n', plan });
    await updateBoardEpic(7, 'awaiting-approval', { boardFile, dir, now });
    assert.deepEqual((await readBoard(boardFile)).epics[0].tasks, [
      { key: 't2', number: null, title: 'Title t2', blockedBy: [5] },
      { key: 't1', number: null, title: 'Title t1', blockedBy: [] },
      { key: 't3', number: null, title: 'Title t3', blockedBy: [12] },
    ]);
  });

  test('filed resolves numbers and key refs through filed.json', async () => {
    const plan = { tasks: [task('t1'), task('t2', ['t1']), task('t3', ['#4', 't2'])] };
    const filed = { tasks: { t1: 9, t2: 10, t3: 11 }, blocks: [] };
    const { dir, boardFile } = await fixture({ epicMd: '# #7 E\n', plan, filed });
    await updateBoardEpic(7, 'filed', { boardFile, dir, now });
    const { tasks, stage } = (await readBoard(boardFile)).epics[0];
    assert.equal(stage, 'filed');
    assert.deepEqual(tasks, [
      { key: 't1', number: 9, title: 'Title t1', blockedBy: [] },
      { key: 't2', number: 10, title: 'Title t2', blockedBy: [9] },
      { key: 't3', number: 11, title: 'Title t3', blockedBy: [4, 10] },
    ]);
  });

  test('re-running replaces the entry in place and preserves other epics and jobs exactly', async () => {
    const jobs = [{ id: '001-a', stage: 'merged', issue: 3, extra: { nested: [1, 2] } }, { id: '002-b', stage: 'build' }];
    const other = { number: 2, title: 'Other', stage: 'filed', tasks: [], updated: '2026-01-01T00:00:00.000Z', custom: true };
    const old = { number: 7, title: 'Old', stage: 'planning', tasks: [], updated: '2026-01-01T00:00:00.000Z' };
    const { dir, boardFile } = await fixture({ epicMd: '# #7 New title\n', board: { jobs, epics: [old, other], note: 'kept' } });
    await updateBoardEpic(7, 'awaiting-approval', { boardFile, dir, now });
    await updateBoardEpic(7, 'awaiting-approval', { boardFile, dir, now });
    const board = await readBoard(boardFile);
    assert.deepEqual(board.jobs, jobs);
    assert.equal(board.note, 'kept');
    assert.equal(board.epics.length, 2);
    assert.deepEqual(board.epics[0], { number: 7, title: 'New title', stage: 'awaiting-approval', tasks: [], updated: NOW });
    assert.deepEqual(board.epics[1], other);
  });

  test('a board without epics gets an epics array and keeps jobs', async () => {
    const jobs = [{ id: '001-a', stage: 'spec' }];
    const { dir, boardFile } = await fixture({ board: { jobs } });
    await updateBoardEpic(3, 'planning', { boardFile, dir, now });
    const board = await readBoard(boardFile);
    assert.deepEqual(board.jobs, jobs);
    assert.equal(board.epics.length, 1);
  });

  test('title falls back to "Epic #<n>" when epic.md is missing', async () => {
    const { dir, boardFile } = await fixture();
    await updateBoardEpic(42, 'planning', { boardFile, dir, now });
    assert.equal((await readBoard(boardFile)).epics[0].title, 'Epic #42');
  });

  test('title is the first heading with only a leading "#<n> " removed', async () => {
    const { dir, boardFile } = await fixture({ epicMd: 'intro line\n\n## #7 Fix #7 parsing\n# Later\n' });
    await updateBoardEpic(7, 'planning', { boardFile, dir, now });
    assert.equal((await readBoard(boardFile)).epics[0].title, 'Fix #7 parsing');
  });

  test('updated defaults to an ISO-8601 UTC timestamp', async () => {
    const { dir, boardFile } = await fixture();
    await updateBoardEpic(7, 'planning', { boardFile, dir });
    assert.match((await readBoard(boardFile)).epics[0].updated, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/);
  });
});

// ---------- AC2: board helper errors ----------

describe('updateBoardEpic errors', () => {
  for (const [label, content] of [['invalid JSON', '{ "jobs": [ '], ['a non-object', '[1, 2]'], ['non-array epics', '{"jobs":[],"epics":{}}']]) {
    test(`a malformed board (${label}) throws and leaves the file byte-for-byte unchanged`, async () => {
      const { dir, boardFile } = await fixture({ board: content });
      await assert.rejects(updateBoardEpic(7, 'planning', { boardFile, dir, now }), /board\.json/);
      assert.equal(await readFile(boardFile, 'utf8'), content);
    });
  }

  test('rejects a bad epic number or stage in the core too', async () => {
    const { dir, boardFile } = await fixture();
    await assert.rejects(updateBoardEpic('1.5', 'planning', { boardFile, dir, now }), /positive integer/);
    await assert.rejects(updateBoardEpic(7, 'done', { boardFile, dir, now }), /planning \| awaiting-approval \| filed/);
  });

  for (const stage of ['awaiting-approval', 'filed']) {
    test(`${stage} with a missing plan.md writes tasks: []`, async () => {
      const { dir, boardFile } = await fixture();
      await updateBoardEpic(7, stage, { boardFile, dir, now });
      assert.deepEqual((await readBoard(boardFile)).epics[0].tasks, []);
    });

    test(`${stage} with an invalid plan.md writes tasks: []`, async () => {
      const { dir, boardFile } = await fixture({ plan: '# Plan\n\nno json\n' });
      await updateBoardEpic(7, stage, { boardFile, dir, now });
      assert.deepEqual((await readBoard(boardFile)).epics[0].tasks, []);
    });
  }

  const runCli = (...args) => spawnSync(process.execPath, [EPIC_CLI, ...args], { encoding: 'utf8' });
  const assertCliError = (result, pattern) => {
    assert.notEqual(result.status, 0);
    const err = result.stderr.trim();
    assert.match(err, pattern);
    assert.equal(err.split('\n').length, 1, `stderr should be one line: ${err}`);
    assert.doesNotMatch(err, /\bat .*:\d+:\d+/, 'no stack trace');
  };

  for (const n of ['abc', '1.5', '0', '-1', '']) {
    test(`CLI: board with epic number ${JSON.stringify(n)} exits non-zero with a fix hint`, () => {
      assertCliError(runCli('board', n, 'planning'), /epic number must be a positive integer/);
    });
  }

  for (const args of [['nope'], []]) {
    test(`CLI: board with stage ${JSON.stringify(args[0])} exits non-zero with the allowed stages`, () => {
      assertCliError(runCli('board', '7', ...args), /stage must be one of planning \| awaiting-approval \| filed/);
    });
  }

  test('CLI: usage mentions board <n> <stage>', () => {
    assertCliError(runCli('bogus'), /board <n> <stage>/);
  });
});

// ---------- AC3: orchestrator uses it ----------

test('the factory skill calls epic.mjs board at the three points', async () => {
  const skill = await readFile(SKILL_MD, 'utf8');
  assert.ok(skill.includes('node factory/epic.mjs validate <n> | file <n> | board <n> <stage>'));
  for (const stage of ['planning', 'awaiting-approval', 'filed']) {
    assert.ok(skill.includes(`node factory/epic.mjs board <n> ${stage}`), `missing board <n> ${stage}`);
  }
  assert.match(skill, /"epics"/);
});

// ---------- AC4: chip status ----------

describe('chipStatus', () => {
  const job = (issue, stage, updated = '2026-01-01T00:00:00.000Z') => ({ id: `x-${issue}-${stage}`, issue, stage, updated });

  test('maps the most recently updated job for the task issue', () => {
    const t = { key: 't1', number: 10, blockedBy: [] };
    assert.equal(chipStatus(t, [job(10, 'merged')]), 'merged');
    assert.equal(chipStatus(t, [job(10, 'needs-human')]), 'needs-human');
    assert.equal(chipStatus(t, [job(10, 'rejected')]), 'needs-human');
    for (const stage of ['intake', 'spec', 'build', 'checks', 'review', 'approve', 'weird']) {
      assert.equal(chipStatus(t, [job(10, stage)]), 'building', stage);
    }
    const jobs = [job(10, 'rejected', '2026-01-01T00:00:00.000Z'), job(10, 'merged', '2026-03-01T00:00:00.000Z'), job(10, 'build', '2026-02-01T00:00:00.000Z')];
    assert.equal(chipStatus(t, jobs), 'merged');
    assert.equal(chipStatus(t, [...jobs].reverse()), 'merged');
  });

  test('a job wins over blockers', () => {
    assert.equal(chipStatus({ number: 10, blockedBy: [9] }, [job(10, 'build')]), 'building');
  });

  test('without a job: blocked unless every blocker has a merged job', () => {
    const t = { key: 't2', number: 10, blockedBy: [9, 4] };
    assert.equal(chipStatus(t, []), 'blocked');
    assert.equal(chipStatus(t, [job(9, 'merged')]), 'blocked');
    assert.equal(chipStatus(t, [job(9, 'merged'), job(4, 'build')]), 'blocked');
    assert.equal(chipStatus(t, [job(9, 'merged'), job(4, 'merged')]), 'queued');
    assert.equal(chipStatus({ key: 't1', number: 10, blockedBy: [] }, []), 'queued');
    assert.equal(chipStatus({ key: 't1', number: 10, blockedBy: [9] }, [job(9, 'rejected'), job(9, 'merged', '2025-01-01T00:00:00.000Z')]), 'queued');
  });

  test('a task with number null follows the no-job rule', () => {
    assert.equal(chipStatus({ key: 't1', number: null, blockedBy: [] }, [{ issue: null, stage: 'build' }]), 'queued');
    assert.equal(chipStatus({ key: 't1', number: null, blockedBy: [5] }, []), 'blocked');
    assert.equal(chipStatus({ key: 't1', number: null, blockedBy: [5] }, [job(5, 'merged')]), 'queued');
  });

  test('never throws on missing or non-array jobs / blockedBy', () => {
    for (const jobs of [undefined, null, 'x', {}, 3, [null, 'x', 7]]) {
      assert.equal(chipStatus({ number: 1, blockedBy: 'nope' }, jobs), 'queued');
      assert.equal(chipStatus({ number: 1 }, jobs), 'queued');
    }
    assert.equal(chipStatus(undefined, undefined), 'queued');
    assert.equal(chipStatus(null, [job(1, 'build')]), 'queued');
  });
});

// ---------- AC5: strip rendering ----------

describe('epicsStripHtml', () => {
  const epic = (over = {}) => ({ number: 7, title: 'Epic seven', stage: 'filed', tasks: [], updated: '2026-01-01T00:00:00.000Z', ...over });

  test('returns "" for missing, non-array or empty epics', () => {
    for (const epics of [undefined, null, {}, 'x', []]) assert.equal(epicsStripHtml(epics, []), '');
  });

  test('renders one button per epic, newest first, with number, title and stage', () => {
    const html = epicsStripHtml([epic({ number: 3, title: 'Older', updated: '2026-01-01T00:00:00.000Z' }), epic({ number: 8, title: 'Newer', stage: 'planning', updated: '2026-02-01T00:00:00.000Z' })], []);
    const buttons = html.match(/<button\b[^>]*data-epic="(\d+)"/g);
    assert.equal(buttons.length, 2);
    assert.deepEqual(buttons.map((b) => b.match(/data-epic="(\d+)"/)[1]), ['8', '3']);
    assert.match(html, /#8/);
    assert.match(html, /Newer/);
    assert.match(html, /planning/);
    assert.match(html, /Older/);
    assert.equal((html.match(/<\/button>/g) ?? []).length, 2);
  });

  test('renders one chip per task with status title, aria-label and class', () => {
    const tasks = [
      { key: 't1', number: 9, title: 'First', blockedBy: [] },
      { key: 't2', number: 10, title: 'Second', blockedBy: [9] },
      { key: 't3', number: null, title: 'Third', blockedBy: [] },
    ];
    const html = epicsStripHtml([epic({ tasks })], [{ issue: 9, stage: 'review', updated: NOW }]);
    assert.match(html, /<[^>]*class="[^"]*\bchip-building\b[^"]*"[^>]*title="First \(building\)"[^>]*aria-label="First \(building\)"[^>]*>#9</);
    assert.match(html, /class="[^"]*\bchip-blocked\b[^"]*"[^>]*title="Second \(blocked\)"[^>]*aria-label="Second \(blocked\)"[^>]*>#10</);
    assert.match(html, /class="[^"]*\bchip-queued\b[^"]*"[^>]*title="Third \(queued\)"[^>]*aria-label="Third \(queued\)"[^>]*>t3</);
    assert.equal((html.match(/\bchip-(queued|blocked|building|merged|needs-human)\b/g) ?? []).length, 3);
  });

  test('escapes titles, stages and task keys', () => {
    const html = epicsStripHtml([epic({ title: XSS, stage: XSS, tasks: [{ key: XSS, number: null, title: XSS, blockedBy: [] }] })], []);
    assert.match(html, /&lt;img/);
    assert.doesNotMatch(html, /<img/);
  });

  test('skips epics whose number is not a positive integer', () => {
    const html = epicsStripHtml([epic({ number: '1" onclick="x' }), epic({ number: 1.5 }), epic({ number: 5 })], []);
    assert.doesNotMatch(html, /onclick/);
    assert.equal((html.match(/data-epic=/g) ?? []).length, 1);
    assert.match(html, /data-epic="5"/);
    assert.equal(epicsStripHtml([epic({ number: '1" onclick="x' })], []), '');
  });

  test('a non-integer task number falls back to the escaped key', () => {
    const html = epicsStripHtml([epic({ tasks: [{ key: 'k1', number: '9" x="y', title: 'T', blockedBy: [] }] })], []);
    assert.doesNotMatch(html, /x="y/);
    assert.match(html, />k1</);
  });

  test('esc escapes the five HTML metacharacters', () => {
    assert.equal(esc(`<a href="x" title='y'>&</a>`), '&lt;a href=&quot;x&quot; title=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
    assert.equal(esc(undefined), '');
  });
});

// ---------- AC6: server ----------

describe('dashboard server', () => {
  let server;
  let base;

  before(async () => {
    const root = await mkdtemp(join(tmpdir(), 'factory-serve-'));
    await writeFile(join(root, 'dashboard.html'), '<!doctype html><title>dash</title>');
    await writeFile(join(root, 'board.json'), '{"jobs":[]}');
    await writeFile(join(root, 'epic.mjs'), 'export {}');
    await writeFile(join(root, 'serve.mjs'), 'export {}');
    await copyFile(EPICS_MODULE, join(root, 'dashboard-epics.mjs'));
    await mkdir(join(root, 'epics', '7'), { recursive: true });
    await writeFile(join(root, 'epics', '7', 'plan.md'), '# Plan\n');
    await writeFile(join(root, 'epics', '7', 'epic.md'), '# Epic\n');
    await mkdir(join(root, 'epics', '8', 'plan.md'), { recursive: true });
    await mkdir(join(root, 'jobs', '001-demo', 'round-1'), { recursive: true });
    await writeFile(join(root, 'jobs', '001-demo', 'spec.md'), '# Spec\n');
    await writeFile(join(root, 'jobs', '001-demo', 'round-1', 'review-code.md'), 'VERDICT: PASS\n');
    server = createDashboardServer({ root });
    await new Promise((resolve) => server.listen(0, '::1', resolve));
    base = `http://[::1]:${server.address().port}`;
  });

  after(() => new Promise((resolve) => server.close(resolve)));

  test('GET /api/epic-files lists plan.md when it exists', async () => {
    const res = await fetch(`${base}/api/epic-files?epic=7`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /application\/json/);
    assert.deepEqual(await res.json(), { files: ['plan.md'] });
  });

  test('GET /api/epic-files returns [] when plan.md is missing or not a file', async () => {
    for (const n of ['9', '8']) {
      const res = await fetch(`${base}/api/epic-files?epic=${n}`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { files: [] });
    }
  });

  for (const query of ['?epic=0', '?epic=-1', '?epic=1.5', '?epic=abc', '?epic=7/../..', '?epic=%2e%2e', '?epic=', '', '?epic=1234567890', '?epic=07']) {
    test(`GET /api/epic-files${query} returns 400 JSON`, async () => {
      const res = await fetch(`${base}/api/epic-files${query}`);
      assert.equal(res.status, 400);
      assert.match(res.headers.get('content-type'), /application\/json/);
      const body = await res.json();
      assert.equal(typeof body.error, 'string');
      assert.match(body.error, /positive integer/);
    });
  }

  test('GET /dashboard-epics.mjs is served as JavaScript', async () => {
    const res = await fetch(`${base}/dashboard-epics.mjs`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /^text\/javascript/);
    assert.match(await res.text(), /export function chipStatus/);
  });

  for (const p of ['/epic.mjs', '/serve.mjs', '/epics/../epic.mjs', '/tracker/index.mjs']) {
    test(`GET ${p} returns 404`, async () => {
      assert.equal((await fetch(`${base}${p}`)).status, 404);
    });
  }

  for (const p of ['/', '/api/epic-files?epic=7', '/dashboard-epics.mjs', '/board.json']) {
    test(`POST ${p} returns 405`, async () => {
      assert.equal((await fetch(`${base}${p}`, { method: 'POST', body: 'x' })).status, 405);
    });
  }

  test('/ and /api/files behave as before', async () => {
    const home = await fetch(`${base}/`);
    assert.equal(home.status, 200);
    assert.match(home.headers.get('content-type'), /text\/html/);
    assert.equal(await home.text(), '<!doctype html><title>dash</title>');

    const files = await fetch(`${base}/api/files?job=001-demo`);
    assert.deepEqual(await files.json(), { files: ['round-1/review-code.md', 'spec.md'] });
    assert.deepEqual(await (await fetch(`${base}/api/files?job=002-none`)).json(), { files: [] });
    assert.equal((await fetch(`${base}/api/files?job=../x`)).status, 400);
  });

  test('epic plan.md is reachable through the static route', async () => {
    const res = await fetch(`${base}/epics/7/plan.md`);
    assert.equal(res.status, 200);
    assert.equal(await res.text(), '# Plan\n');
  });
});

// ---------- AC7: dashboard wiring ----------

test('dashboard.html wires the Epics strip', async () => {
  const html = await readFile(DASHBOARD_HTML, 'utf8');
  const epicsAt = html.search(/<section\b[^>]*id="epics"/);
  const boardAt = html.indexOf('id="board"');
  assert.ok(epicsAt > -1, 'Epics region missing');
  assert.ok(epicsAt < boardAt, 'Epics region must come before id="board"');
  assert.match(html, /<section\b[^>]*aria-label="Epics"/);
  assert.match(html, /<script type="module">/);
  assert.match(html, /from '\.\/dashboard-epics\.mjs'/);
  assert.match(html, /api\/epic-files/);
  assert.match(html, /@media \(prefers-reduced-motion: reduce\)/);
  assert.match(html, /No plan yet/);
});
