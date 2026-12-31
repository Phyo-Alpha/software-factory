#!/usr/bin/env node
// Files an approved epic plan as tracker sub-issues, the same way every time.
//   node factory/epic.mjs validate <n>   check factory/epics/<n>/plan.md (no tracker calls)
//   node factory/epic.mjs file <n>       create sub-issues in dependency order, add blocked-by links
//   node factory/epic.mjs board <n> <stage>  upsert epic n into factory/board.json "epics" (dashboard)
//
// `file` is idempotent: factory/epics/<n>/filed.json records each task and link as
// soon as it exists, and a child whose exact title is already under the epic is
// reused, so a re-run after a partial failure never creates duplicates.
// filed.json shape: { "tasks": { "<key>": <number> }, "blocks": ["<task#><-<blocker#>"] }
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadTracker } from './tracker/index.mjs';

const USAGE = 'usage: node factory/epic.mjs validate <n> | file <n> | board <n> <stage>';
const BOARD_STAGES = ['planning', 'awaiting-approval', 'filed'];
const BOARD_FILE = fileURLToPath(new URL('./board.json', import.meta.url));
const JSON_BLOCK = /^```json[^\S\r\n]*\r?\n([\s\S]*?)^```[^\S\r\n]*$/gm;
const ISSUE_REF = /^#[1-9]\d*$/;
const EPIC_NUMBER = /^[1-9]\d*$/;

const isNonEmptyString = (value) => typeof value === 'string' && value.trim() !== '';
const isIssueNumber = (value) => Number.isInteger(value) && value > 0;
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const epicDir = (n) => fileURLToPath(new URL(`./epics/${n}/`, import.meta.url));

function extractJson(markdown) {
  const blocks = [...markdown.matchAll(JSON_BLOCK)];
  if (blocks.length !== 1) {
    throw new Error(`plan.md must contain exactly one \`\`\`json block (found ${blocks.length})`);
  }
  try {
    return JSON.parse(blocks[0][1]);
  } catch (err) {
    throw new Error(`plan.md json block is not valid JSON: ${err.message}`);
  }
}

function validateTask(task, index) {
  if (!isObject(task) || !isNonEmptyString(task.key)) {
    throw new Error(`task ${index + 1} in plan.md must have a non-empty string "key"`);
  }
  const { key } = task;
  if (!isNonEmptyString(task.title)) throw new Error(`task "${key}" must have a non-empty string "title"`);
  if (typeof task.body !== 'string') throw new Error(`task "${key}" must have a string "body"`);
  if (!Array.isArray(task.blockedBy)) {
    throw new Error(`task "${key}": "blockedBy" must be an array of task keys or "#<issue number>" (use [] for none)`);
  }
  return { key, title: task.title, body: task.body, blockedBy: [...new Set(task.blockedBy)] };
}

function assertUnique(tasks) {
  const keys = new Set();
  const titles = new Map();
  for (const { key, title } of tasks) {
    if (keys.has(key)) throw new Error(`duplicate task key "${key}" in plan.md: every task needs its own key`);
    keys.add(key);
    if (titles.has(title)) {
      throw new Error(`tasks "${titles.get(title)}" and "${key}" have the same title: titles must be unique`);
    }
    titles.set(title, key);
  }
  for (const { key, blockedBy } of tasks) {
    const unknown = blockedBy.find((ref) => !(typeof ref === 'string' && (keys.has(ref) || ISSUE_REF.test(ref))));
    if (unknown !== undefined) {
      throw new Error(`task "${key}" is blocked by unknown key ${JSON.stringify(unknown)} (use a task key from this plan or "#<issue number>")`);
    }
  }
}

/**
 * Parses and validates the single ```json block of a plan.md.
 * @param {string} markdown plan.md content
 * @param {number|string} [expectedEpic] when given, a differing `epic` field is rejected
 * @returns {{ epic: number|undefined, tasks: Array<{key, title, body, blockedBy: string[]}> }}
 */
export function parsePlan(markdown, expectedEpic) {
  const plan = extractJson(markdown);
  if (!isObject(plan) || !Array.isArray(plan.tasks) || plan.tasks.length === 0) {
    throw new Error('plan.md json block must have a non-empty "tasks" array');
  }
  if (expectedEpic !== undefined && plan.epic !== undefined && String(plan.epic) !== String(expectedEpic)) {
    throw new Error(`plan.md is for epic #${plan.epic}, not #${expectedEpic}: check the epic number or the plan`);
  }
  const tasks = plan.tasks.map(validateTask);
  assertUnique(tasks);
  topoOrder(tasks);
  return { epic: plan.epic, tasks };
}

function findCycle(remaining, placed) {
  const byKey = new Map(remaining.map((t) => [t.key, t]));
  const path = [];
  let key = remaining[0].key;
  while (!path.includes(key)) {
    path.push(key);
    key = byKey.get(key).blockedBy.find((ref) => byKey.has(ref) && !placed.has(ref));
  }
  return [...path.slice(path.indexOf(key)), key];
}

/**
 * Orders tasks so every task comes after the tasks it is blocked by. Ties keep plan
 * order. `#<n>` references are external and ignored here.
 * @throws {Error} `dependency cycle: a -> b -> a`
 */
export function topoOrder(tasks) {
  const placed = new Set();
  const ordered = [];
  let remaining = [...tasks];
  while (remaining.length) {
    const next = remaining.find((t) => t.blockedBy.every((ref) => ISSUE_REF.test(ref) || placed.has(ref)));
    if (!next) throw new Error(`dependency cycle: ${findCycle(remaining, placed).join(' -> ')}`);
    placed.add(next.key);
    ordered.push(next);
    remaining = remaining.filter((t) => t !== next);
  }
  return ordered;
}

const FILES_HEADING = /^##[^\S\r\n]+Files[^\S\r\n]*$/;
const NEXT_HEADING = /^##[^\S\r\n]/;
const BULLET = /^\s*[-*][^\S\r\n]+(.*)$/;

const cleanPath = (raw) => raw.trim().replace(/^`(.*)`$/, '$1').trim().replace(/^\.\//, '');

/**
 * Lists the repo-relative paths under a task body's `## Files` heading, one per
 * `- ` or `* ` bullet, up to the next `## ` heading. Non-bullet lines are ignored.
 * A body without the heading gives `[]`.
 * @param {string} body task body
 * @returns {string[]} unique paths in body order
 */
export function taskFiles(body) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => FILES_HEADING.test(line));
  if (start === -1) return [];
  const files = [];
  for (const line of lines.slice(start + 1)) {
    if (NEXT_HEADING.test(line)) break;
    const bullet = line.match(BULLET);
    const path = bullet ? cleanPath(bullet[1]) : '';
    if (path && !files.includes(path)) files.push(path);
  }
  return files;
}

/** Test files may be shared freely: they rarely conflict. */
function mustBeOrdered(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  return !(/^tests?\//.test(path) || base.includes('.test.') || base.includes('.spec.'));
}

function ancestorSets(tasks) {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const memo = new Map();
  const ancestors = (key) => {
    if (memo.has(key)) return memo.get(key);
    const found = new Set();
    for (const ref of byKey.get(key).blockedBy) {
      if (!byKey.has(ref)) continue;
      found.add(ref);
      for (const up of ancestors(ref)) found.add(up);
    }
    memo.set(key, found);
    return found;
  };
  return new Map(tasks.map((t) => [t.key, ancestors(t.key)]));
}

/**
 * Warns about sibling tasks that list the same non-test file under `## Files` while
 * neither is blocked by the other, directly or transitively: their jobs could run at
 * once and collide at merge time. Pairs come in plan order, one line per shared path.
 * Expects a cycle-free plan (parsePlan checks that first).
 * @param {Array<{ key: string, body: string, blockedBy: string[] }>} tasks
 * @returns {string[]} warning lines
 */
export function overlapWarnings(tasks) {
  const files = tasks.map((t) => taskFiles(t.body).filter(mustBeOrdered));
  const ancestors = ancestorSets(tasks);
  const warnings = [];
  tasks.forEach((a, i) => {
    tasks.slice(i + 1).forEach((b, offset) => {
      if (ancestors.get(a.key).has(b.key) || ancestors.get(b.key).has(a.key)) return;
      const theirs = new Set(files[i + 1 + offset]);
      for (const path of files[i].filter((p) => theirs.has(p))) {
        warnings.push(`warning: tasks "${a.key}" and "${b.key}" both change ${path}, but neither is blocked by the other`);
      }
    });
  });
  return warnings;
}

async function readPlan(n, dir) {
  try {
    return await readFile(join(dir, 'plan.md'), 'utf8');
  } catch (err) {
    if (err.code !== 'ENOENT') throw err;
    throw new Error(`no plan.md for epic #${n} (looked in ${dir}): run /factory plan ${n} first`);
  }
}

/**
 * Reads and validates plan.md for epic `n`. Makes no tracker calls.
 * @returns {Promise<{ epic: number|undefined, tasks: Array<object>, warnings: string[] }>} warnings never fail validation
 */
export async function validateEpic(n, { dir = epicDir(n) } = {}) {
  const plan = parsePlan(await readPlan(n, dir), n);
  return { ...plan, warnings: overlapWarnings(plan.tasks) };
}

async function loadFiled(dir) {
  const file = join(dir, 'filed.json');
  let raw;
  try {
    raw = await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return { tasks: {}, blocks: [] };
    throw err;
  }
  const fix = `fix or delete ${file} and re-run`;
  let filed;
  try {
    filed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`filed.json is not valid JSON (${err.message}): ${fix}`);
  }
  const tasks = filed?.tasks ?? {};
  const blocks = filed?.blocks ?? [];
  if (!isObject(filed) || !isObject(tasks) || !Object.values(tasks).every(isIssueNumber)) {
    throw new Error(`filed.json must look like { "tasks": { "<key>": <issue number> }, "blocks": [] }: ${fix}`);
  }
  if (!Array.isArray(blocks) || !blocks.every((b) => typeof b === 'string')) {
    throw new Error(`filed.json "blocks" must be an array of "<task#><-<blocker#>" strings: ${fix}`);
  }
  return { ...filed, tasks, blocks };
}

const saveFiled = (dir, filed) => writeFile(join(dir, 'filed.json'), `${JSON.stringify(filed, null, 2)}\n`);

function issueNumberOf(created, key) {
  if (!isIssueNumber(created?.number)) {
    throw new Error(`createChild for "${key}" returned no valid issue number (got ${JSON.stringify(created)}): check the tracker, then re-run; the title match will reuse it if it was created`);
  }
  return created.number;
}

const resolveRef = (ref, filedTasks) => (ISSUE_REF.test(ref) ? Number(ref.slice(1)) : filedTasks[ref]);

/** Renders rows as an aligned `key  issue  blocked by` table. */
export function formatTable(rows) {
  const cells = [
    ['key', 'issue', 'blocked by'],
    ...rows.map((r) => [r.key, `#${r.issue}`, r.blockedBy.map((b) => `#${b}`).join(', ') || '-']),
  ];
  const widths = [0, 1].map((col) => Math.max(...cells.map((c) => c[col].length)));
  return cells.map(([key, issue, blockers]) => `${key.padEnd(widths[0])}  ${issue.padEnd(widths[1])}  ${blockers}`.trimEnd()).join('\n');
}

/**
 * Files the plan for epic `n`: creates missing sub-issues in topological order, then
 * adds missing blocked-by links. Progress is saved to filed.json after every step.
 * @param {number|string} n epic number
 * @param {{ tracker: { createChild, children, block }, dir?: string, log?: (text: string) => void }} options
 * @returns {Promise<Array<{ key: string, issue: number, blockedBy: number[] }>>} table rows, topological order
 */
export async function fileEpic(n, { tracker, dir = epicDir(n), log = (text) => process.stdout.write(`${text}\n`) }) {
  const epicId = String(n);
  const ordered = topoOrder((await validateEpic(n, { dir })).tasks);
  let filed = await loadFiled(dir);

  const existing = new Map();
  for (const child of await tracker.children(epicId)) {
    if (isIssueNumber(child?.number) && !existing.has(child.title)) existing.set(child.title, child.number);
  }

  for (const { key, title, body } of ordered) {
    if (Object.hasOwn(filed.tasks, key)) continue;
    const number = existing.get(title) ?? issueNumberOf(await tracker.createChild(epicId, title, body), key);
    filed = { ...filed, tasks: { ...filed.tasks, [key]: number } };
    await saveFiled(dir, filed);
  }

  const rows = ordered.map(({ key, blockedBy }) => ({
    key,
    issue: filed.tasks[key],
    blockedBy: blockedBy.map((ref) => resolveRef(ref, filed.tasks)),
  }));

  for (const { issue, blockedBy } of rows) {
    for (const blocker of blockedBy) {
      const pair = `${issue}<-${blocker}`;
      if (filed.blocks.includes(pair)) continue;
      await tracker.block(String(issue), String(blocker));
      filed = { ...filed, blocks: [...filed.blocks, pair] };
      await saveFiled(dir, filed);
    }
  }

  log(formatTable(rows));
  return rows;
}

function assertEpicNumber(n) {
  if (!EPIC_NUMBER.test(String(n ?? ''))) throw new Error(`epic number must be a positive integer, got "${n ?? ''}". ${USAGE}`);
}

function assertBoardStage(stage) {
  if (!BOARD_STAGES.includes(stage)) {
    throw new Error(`stage must be one of ${BOARD_STAGES.join(' | ')}, got "${stage ?? ''}". ${USAGE}`);
  }
}

async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

async function epicTitle(n, dir) {
  const heading = (await readOptional(join(dir, 'epic.md')))?.match(/^#{1,6}[^\S\r\n]+(.+?)[^\S\r\n]*$/m);
  const title = heading?.[1].replace(new RegExp(`^#${n}\\s+`), '');
  return title || `Epic #${n}`;
}

// The board is a display aid: a missing or invalid plan.md / filed.json gives empty data, never an error.
const planTasks = (n, dir) => validateEpic(n, { dir }).then(({ tasks }) => tasks, () => []);
const filedTasks = (dir) => loadFiled(dir).then(({ tasks }) => tasks, () => ({}));

async function boardTasks(n, stage, dir) {
  if (stage === 'planning') return [];
  const tasks = await planTasks(n, dir);
  const filed = stage === 'filed' ? await filedTasks(dir) : {};
  return tasks.map(({ key, title, blockedBy }) => ({
    key,
    number: isIssueNumber(filed[key]) ? filed[key] : null,
    title,
    blockedBy: blockedBy.map((ref) => resolveRef(ref, filed)).filter(isIssueNumber),
  }));
}

async function readBoard(boardFile) {
  const raw = await readOptional(boardFile);
  if (raw === null) return { jobs: [] };
  const fix = `fix ${boardFile} by hand (it must look like { "jobs": [], "epics": [] }) and re-run`;
  let board;
  try {
    board = JSON.parse(raw);
  } catch (err) {
    throw new Error(`board.json is not valid JSON (${err.message}): ${fix}`);
  }
  if (!isObject(board) || (board.epics !== undefined && !Array.isArray(board.epics))) {
    throw new Error(`board.json must be an object with an optional "epics" array: ${fix}`);
  }
  return board;
}

/**
 * Upserts epic `n` into board.json's `epics` array (keyed by `number`) for the
 * dashboard. Only `epics` changes; `jobs` and every other key are kept as they are.
 * A missing or invalid plan.md gives `tasks: []`. A malformed board.json throws
 * before anything is written.
 * @param {number|string} n epic number
 * @param {'planning'|'awaiting-approval'|'filed'} stage
 * @param {{ boardFile?: string, dir?: string, now?: () => Date|string }} [options]
 * @returns {Promise<object>} the entry that was written
 */
export async function updateBoardEpic(n, stage, { boardFile = BOARD_FILE, dir, now = () => new Date() } = {}) {
  assertEpicNumber(n);
  assertBoardStage(stage);
  const number = Number(n);
  const epicFolder = dir ?? epicDir(number);
  const board = await readBoard(boardFile);
  const entry = {
    number,
    title: await epicTitle(number, epicFolder),
    stage,
    tasks: await boardTasks(number, stage, epicFolder),
    updated: new Date(now()).toISOString(),
  };
  const epics = board.epics ?? [];
  const index = epics.findIndex((e) => e?.number === number);
  const nextEpics = index === -1 ? [...epics, entry] : epics.map((e, i) => (i === index ? entry : e));
  await writeFile(boardFile, `${JSON.stringify({ ...board, epics: nextEpics }, null, 2)}\n`);
  return entry;
}

async function main([command, n, ...extra]) {
  if (command === 'board') {
    if (extra.length > 1) throw new Error(USAGE);
    const entry = await updateBoardEpic(n, extra[0]);
    process.stdout.write(`board: epic #${entry.number} is ${entry.stage} (${entry.tasks.length} task${entry.tasks.length === 1 ? '' : 's'})\n`);
    return;
  }
  if (!['validate', 'file'].includes(command) || extra.length) throw new Error(USAGE);
  assertEpicNumber(n);
  if (command === 'validate') {
    const { tasks, warnings } = await validateEpic(n);
    process.stdout.write(`plan for epic #${n} is valid: ${tasks.length} task${tasks.length === 1 ? '' : 's'}\n`);
    for (const warning of warnings) process.stdout.write(`${warning}\n`);
    return;
  }
  await fileEpic(n, { tracker: await loadTracker() });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.stderr?.trim() || err.message);
    process.exit(1);
  });
}
