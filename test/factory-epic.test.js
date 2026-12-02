import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePlan, topoOrder, fileEpic, formatTable } from '../factory/epic.mjs';

const EPIC_CLI = fileURLToPath(new URL('../factory/epic.mjs', import.meta.url));
const SKILL_MD = new URL('../.claude/skills/factory/SKILL.md', import.meta.url);

const task = (key, blockedBy = [], over = {}) => ({ key, title: `Title ${key}`, body: `Body ${key}`, blockedBy, ...over });
const planMd = (plan) => `# Plan\n\nProse.\n\n\`\`\`\nt1\n └── t2\n\`\`\`\n\n\`\`\`json\n${JSON.stringify(plan, null, 2)}\n\`\`\`\n`;

/** Fake tracker: counts issue numbers, records calls, can throw on the Nth createChild. */
function fakeTracker({ start = 9, failOnCreate = 0, existing = [], onCreate } = {}) {
  let next = start;
  let creates = 0;
  const created = [...existing];
  const calls = { createChild: [], children: [], block: [] };
  return {
    calls,
    created,
    async children(id) {
      calls.children.push(id);
      return created.map((t) => ({ ...t }));
    },
    async createChild(parentId, title, body) {
      creates += 1;
      if (creates === failOnCreate) throw new Error('tracker down');
      if (onCreate) await onCreate({ parentId, title, body });
      calls.createChild.push([parentId, title, body]);
      const t = { id: String(next), number: next, title, parent: Number(parentId) };
      next += 1;
      created.push(t);
      return t;
    },
    async block(id, blockerId) {
      calls.block.push([id, blockerId]);
    },
  };
}

async function tempEpic(plan, filed) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-epic-'));
  await writeFile(join(dir, 'plan.md'), typeof plan === 'string' ? plan : planMd(plan));
  if (filed !== undefined) await writeFile(join(dir, 'filed.json'), typeof filed === 'string' ? filed : JSON.stringify(filed));
  return dir;
}

const readFiled = async (dir) => JSON.parse(await readFile(join(dir, 'filed.json'), 'utf8'));
const silent = () => {};

// ---------- AC1: validation ----------

test('parsePlan returns the parsed tasks for a valid plan', () => {
  const { epic, tasks } = parsePlan(planMd({ epic: 8, tasks: [task('t1'), task('t2', ['t1', '#5'])] }), 8);
  assert.equal(epic, 8);
  assert.deepEqual(tasks.map((t) => t.key), ['t1', 't2']);
  assert.deepEqual(tasks[1].blockedBy, ['t1', '#5']);
});

test('parsePlan allows a missing epic field', () => {
  assert.equal(parsePlan(planMd({ tasks: [task('t1')] }), 3).tasks.length, 1);
});

test('parsePlan rejects zero or several json blocks', () => {
  assert.throws(() => parsePlan('# Plan\n\nno json here\n'), /exactly one ```json block \(found 0\)/);
  const two = planMd({ tasks: [task('t1')] }) + planMd({ tasks: [task('t2')] });
  assert.throws(() => parsePlan(two), /exactly one ```json block \(found 2\)/);
});

test('parsePlan rejects invalid JSON', () => {
  assert.throws(() => parsePlan('```json\n{ "tasks": [ }\n```\n'), /not valid JSON/);
});

test('parsePlan rejects missing or empty tasks', () => {
  assert.throws(() => parsePlan(planMd({ epic: 1 })), /"tasks"/);
  assert.throws(() => parsePlan(planMd({ tasks: [] })), /"tasks"/);
  assert.throws(() => parsePlan(planMd([1, 2])), /"tasks"/);
});

test('parsePlan rejects tasks without a key, title or body', () => {
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1'), task('')] })), /task 2.*"key"/);
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', [], { title: ' ' })] })), /task "t1".*"title"/);
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', [], { title: 3 })] })), /task "t1".*"title"/);
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', [], { body: undefined })] })), /task "t1".*"body"/);
  assert.throws(() => parsePlan(planMd({ tasks: ['t1'] })), /task 1/);
});

test('parsePlan rejects a blockedBy that is not an array', () => {
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', 't0')] })), /task "t1".*"blockedBy" must be an array/);
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', [], { blockedBy: undefined })] })), /task "t1".*"blockedBy" must be an array/);
});

test('parsePlan rejects duplicate keys and duplicate titles', () => {
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1'), task('t1')] })), /duplicate task key "t1"/);
  const sameTitle = { tasks: [task('t1'), task('t2', [], { title: 'Title t1' })] };
  assert.throws(() => parsePlan(planMd(sameTitle)), /"t1" and "t2".*same title/);
});

test('parsePlan rejects unknown blockedBy references', () => {
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1'), task('t3', ['t9'])] })), /task "t3" is blocked by unknown key "t9"/);
  for (const bad of ['#0', '#-1', '#x', '#1.5', 7, null]) {
    assert.throws(() => parsePlan(planMd({ tasks: [task('t1', [bad])] })), /task "t1" is blocked by unknown key/, String(bad));
  }
});

test('parsePlan rejects a dependency cycle and names its keys', () => {
  const plan = { tasks: [task('t0'), task('t1', ['t2']), task('t2', ['t1', 't0'])] };
  assert.throws(() => parsePlan(planMd(plan)), /dependency cycle: t1 -> t2 -> t1/);
  assert.throws(() => parsePlan(planMd({ tasks: [task('t1', ['t1'])] })), /dependency cycle: t1 -> t1/);
});

test('parsePlan rejects a plan written for another epic', () => {
  assert.throws(() => parsePlan(planMd({ epic: 8, tasks: [task('t1')] }), 9), /plan\.md is for epic #8, not #9/);
});

test('topoOrder sorts by dependency and keeps plan order for ties', () => {
  const tasks = [task('t2', ['t1']), task('t3'), task('t1'), task('t4', ['t2', '#40'])];
  assert.deepEqual(topoOrder(tasks).map((t) => t.key), ['t3', 't1', 't2', 't4']);
});

test('validating makes no tracker calls (fileEpic on an invalid plan)', async () => {
  const dir = await tempEpic({ tasks: [task('t1', ['t9'])] });
  const tracker = fakeTracker();
  await assert.rejects(() => fileEpic(3, { tracker, dir, log: silent }), /unknown key "t9"/);
  assert.deepEqual(tracker.calls, { createChild: [], children: [], block: [] });
});

// ---------- AC2: CLI errors ----------

const runCli = (...args) => spawnSync(process.execPath, [EPIC_CLI, ...args], { encoding: 'utf8' });

function assertCliError(result, pattern) {
  assert.notEqual(result.status, 0);
  const err = result.stderr.trim();
  assert.match(err, pattern);
  assert.equal(err.split('\n').length, 1, `stderr should be one line: ${err}`);
  assert.doesNotMatch(err, /\n\s+at |Error:/);
}

test('CLI: validate on a missing plan exits non-zero with a one-line fix hint', () => {
  assertCliError(runCli('validate', '999999'), /plan\.md.*999999.*\/factory plan 999999/);
});

test('CLI: a bad command or a non-numeric epic exits non-zero with usage', () => {
  assertCliError(runCli('frobnicate', '8'), /usage: node factory\/epic\.mjs/);
  assertCliError(runCli('validate', 'abc'), /positive integer/);
  assertCliError(runCli(), /usage: node factory\/epic\.mjs/);
});

// ---------- AC3: ordering and number parsing ----------

test('fileEpic creates children in topological order with String(n)', async () => {
  const dir = await tempEpic({ epic: 8, tasks: [task('t2', ['t1']), task('t1')] });
  const tracker = fakeTracker();
  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.createChild, [['8', 'Title t1', 'Body t1'], ['8', 'Title t2', 'Body t2']]);
  assert.deepEqual(tracker.calls.children, ['8']);
  assert.deepEqual((await readFiled(dir)).tasks, { t1: 9, t2: 10 });
});

test('fileEpic fails clearly when createChild returns no positive integer number', async () => {
  for (const bad of [{ number: '9' }, { number: 0 }, {}, null, 9]) {
    const dir = await tempEpic({ tasks: [task('t1')] });
    const tracker = { ...fakeTracker(), createChild: async () => bad };
    await assert.rejects(() => fileEpic(8, { tracker, dir, log: silent }), /createChild for "t1".*issue number/, JSON.stringify(bad));
  }
});

// ---------- AC4: filed.json and links ----------

test('filed.json records each task before the next createChild starts', async () => {
  const dir = await tempEpic({ tasks: [task('t1'), task('t2', ['t1']), task('t3', ['t2'])] });
  const seen = [];
  const tracker = fakeTracker({ onCreate: async () => {
    try { seen.push(Object.keys((await readFiled(dir)).tasks)); } catch { seen.push(null); }
  } });
  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(seen, [null, ['t1'], ['t1', 't2']]);
});

test('fileEpic adds each blocked-by link once and records it, with #refs used directly', async () => {
  const dir = await tempEpic({ tasks: [task('t2', ['t1', '#123']), task('t1'), task('t3', ['t1', 't2'])] });
  const tracker = fakeTracker();
  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.block, [['10', '9'], ['10', '123'], ['11', '9'], ['11', '10']]);
  const raw = await readFile(join(dir, 'filed.json'), 'utf8');
  assert.ok(raw.endsWith('}\n'));
  assert.equal(raw, `${JSON.stringify({ tasks: { t1: 9, t2: 10, t3: 11 }, blocks: ['10<-9', '10<-123', '11<-9', '11<-10'] }, null, 2)}\n`);
});

test('filed.json is written right after each successful block call', async () => {
  const dir = await tempEpic({ tasks: [task('t1'), task('t2', ['t1']), task('t3', ['t2'])] });
  const tracker = fakeTracker();
  const seen = [];
  tracker.block = async (id, blockerId) => {
    seen.push((await readFiled(dir)).blocks);
    if (id === '11') throw new Error('link failed');
  };
  await assert.rejects(() => fileEpic(8, { tracker, dir, log: silent }), /link failed/);
  assert.deepEqual(seen, [[], ['10<-9']]);
  assert.deepEqual((await readFiled(dir)).blocks, ['10<-9']);
});

test('an existing epic-8 style filed.json is understood without migration', async () => {
  const chain = [task('t1'), task('t2', ['t1']), task('t3', ['t2']), task('t4', ['t3'])];
  const filed = { tasks: { t1: 9, t2: 10, t3: 11, t4: 12 }, blocks: ['10<-9', '11<-10', '12<-11'] };
  const dir = await tempEpic({ epic: 8, tasks: chain }, `${JSON.stringify(filed, null, 2)}\n`);
  const tracker = fakeTracker({ start: 13 });
  const rows = await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.createChild, []);
  assert.deepEqual(tracker.calls.block, []);
  assert.deepEqual(rows.map((r) => [r.key, r.issue]), [['t1', 9], ['t2', 10], ['t3', 11], ['t4', 12]]);
  assert.deepEqual(await readFiled(dir), filed);
});

test('filed.json keeps extra keys and entries it already has', async () => {
  const dir = await tempEpic({ tasks: [task('t1'), task('t2', ['t1'])] }, { note: 'hand-fixed', tasks: { old: 3 }, blocks: ['3<-2'] });
  await fileEpic(8, { tracker: fakeTracker(), dir, log: silent });
  assert.deepEqual(await readFiled(dir), { note: 'hand-fixed', tasks: { old: 3, t1: 9, t2: 10 }, blocks: ['3<-2', '10<-9'] });
});

test('a malformed filed.json stops before any create with a clear error', async () => {
  for (const bad of ['{ nope', '[]', '{"tasks": {"t1": "9"}}', '{"blocks": "10<-9"}']) {
    const dir = await tempEpic({ tasks: [task('t1')] }, bad);
    const tracker = fakeTracker();
    await assert.rejects(() => fileEpic(8, { tracker, dir, log: silent }), /filed\.json/, bad);
    assert.deepEqual(tracker.calls.createChild, [], bad);
  }
});

// ---------- AC5: idempotent re-run ----------

test('re-running after a failed 3rd createChild files every task and link exactly once', async () => {
  const plan = { tasks: [task('t1'), task('t2', ['t1']), task('t3', ['t2']), task('t4', ['t3', 't1'])] };
  const dir = await tempEpic(plan);
  const tracker = fakeTracker({ failOnCreate: 3 });
  await assert.rejects(() => fileEpic(8, { tracker, dir, log: silent }), /tracker down/);
  assert.deepEqual((await readFiled(dir)).tasks, { t1: 9, t2: 10 });
  assert.deepEqual(tracker.calls.block, []);

  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.createChild.map((c) => c[1]), ['Title t1', 'Title t2', 'Title t3', 'Title t4']);
  assert.deepEqual(tracker.calls.block, [['10', '9'], ['11', '10'], ['12', '11'], ['12', '9']]);
  assert.deepEqual(await readFiled(dir), { tasks: { t1: 9, t2: 10, t3: 11, t4: 12 }, blocks: ['10<-9', '11<-10', '12<-11', '12<-9'] });

  await fileEpic(8, { tracker, dir, log: silent });
  assert.equal(tracker.calls.createChild.length, 4);
  assert.equal(tracker.calls.block.length, 4);
});

test('a child created before a crash but missing from filed.json is reused by exact title', async () => {
  const dir = await tempEpic({ tasks: [task('t1'), task('t2', ['t1'])] }, { tasks: {}, blocks: [] });
  const existing = [{ id: '20', number: 20, title: 'Title t1' }, { id: '21', number: 21, title: 'title t2' }];
  const tracker = fakeTracker({ start: 30, existing });
  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.createChild.map((c) => c[1]), ['Title t2']);
  assert.deepEqual(await readFiled(dir), { tasks: { t1: 20, t2: 30 }, blocks: ['30<-20'] });
});

test('pairs already in blocks are not passed to block again', async () => {
  const dir = await tempEpic({ tasks: [task('t1'), task('t2', ['t1', '#5'])] }, { tasks: { t1: 9, t2: 10 }, blocks: ['10<-9'] });
  const tracker = fakeTracker();
  await fileEpic(8, { tracker, dir, log: silent });
  assert.deepEqual(tracker.calls.block, [['10', '5']]);
});

// ---------- AC6: table output ----------

test('fileEpic returns rows in topological order and logs an aligned table', async () => {
  const dir = await tempEpic({ tasks: [task('t2', ['t1', '#123']), task('t1')] });
  const lines = [];
  const rows = await fileEpic(8, { tracker: fakeTracker(), dir, log: (s) => lines.push(s) });
  assert.deepEqual(rows, [
    { key: 't1', issue: 9, blockedBy: [] },
    { key: 't2', issue: 10, blockedBy: [9, 123] },
  ]);
  assert.equal(lines.join('\n'), 'key  issue  blocked by\nt1   #9     -\nt2   #10    #9, #123');
});

test('formatTable matches the documented layout', () => {
  const table = formatTable([{ key: 't1', issue: 9, blockedBy: [] }, { key: 't2', issue: 10, blockedBy: [9] }]);
  assert.equal(table, 'key  issue  blocked by\nt1   #9     -\nt2   #10    #9');
});

// ---------- AC7: orchestrator uses it ----------

test('the factory skill files approved plans through factory/epic.mjs', async () => {
  const skill = await readFile(SKILL_MD, 'utf8');
  assert.ok(skill.includes('node factory/epic.mjs validate <n>'));
  assert.ok(skill.includes('factory/epic.mjs file'));
  assert.ok(skill.includes('node factory/epic.mjs validate <n> | file <n>'));
  assert.doesNotMatch(skill, /<key>\.md/);
});
