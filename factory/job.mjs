#!/usr/bin/env node
// Issue-job steps for the /factory orchestrator, as tested tools instead of
// scratchpad scripts. Every command that can wait runs through job-run.mjs
// (600 s cap; checks also wait at most 600 s for the shared lock).
//   node factory/job.mjs start   <id> <n>        preflight, tracker start, JOB/issue.md, worktree, JOB/base, board intake
//   node factory/job.mjs board   <id> '<json>'   upsert one job in factory/board.json (locked); prints a summary line
//   node factory/job.mjs board   <id> -          the same, with the JSON patch read from stdin
//   node factory/job.mjs chips   <id> <round> [reviewer...]
//                                                review chips from JOB/round-<round>/review-*.md line 1; each listed
//                                                reviewer whose file is missing gets CHANGES (run with the list once all returned)
//   node factory/job.mjs gate    <id> <round>    locked checks in WT -> JOB/round-<round>/checks.{log,md}; exit 0 PASS, 1 FAIL
//   node factory/job.mjs land    <id> [--owner-approved]
//                                                after the approver: standalone issue -> its PR, merged or handed to the owner;
//                                                task of an epic -> into the epic's one branch and one PR (job-land.mjs).
//                                                exit 0 done, 1 needs-human (set), 2 refused or usage, 3 back to the builder
//   node factory/job.mjs collect-followups <id>  append the job's review and decision follow-ups to factory/followups.md
//   node factory/job.mjs followups               open follow-up count and the last 10 open items
// <id> is NNN-slug, <n> and <round> are positive integers; anything else exits 2.
// Tests may point the tool elsewhere with FACTORY_BOARD, FACTORY_JOBS, FACTORY_WORKTREES, FACTORY_FOLLOWUPS,
// FACTORY_BOARD_LOCK and FACTORY_MERGE_LOCK.
import { access, mkdir, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BASE_BRANCH } from './config.mjs';
import {
  BOARD_LOCK,
  CAP_SECONDS,
  LockWaitError,
  MERGE_LOCK,
  TIMEOUT_EXIT,
  checksCap,
  mustRun,
  repoRoot,
  runBounded,
  runChecks as runLockedChecks,
  withLock,
} from './job-run.mjs';

export {
  BOARD_LOCK,
  CHECKS_LOCK,
  MERGE_LOCK,
  boardLockArgv,
  boundedArgv,
  checksArgv,
  checksCap,
  mergeLockArgv,
} from './job-run.mjs';

const USAGE = `usage: node factory/job.mjs start <id> <n> | board <id> '<json>'|- | chips <id> <round> [reviewer...] | gate <id> <round>
  | land <id> [--owner-approved] | collect-followups <id> | followups
  <id> is NNN-slug (e.g. 104-factory-tools); <n> and <round> are positive integers
  board <id> - reads the JSON patch from stdin`;
const JOB_ID = /^\d{3}-[a-z0-9-]+$/;
const POSITIVE_INT = /^[1-9]\d*$/;
const REVIEWERS = ['security', 'ux', 'ui', 'code'];
const VERDICT = /^VERDICT: *(PASS|CHANGES)\b/;
const FAIL_LINE = /^ FAIL|^not ok|error TS|✗|✖|×/;
const LOG_TAIL_LINES = 60;
const PRINT_TAIL_LINES = 4;
const PRINT_FAIL_LINES = 15;
const ROUND_DIR = /^round-(\d+)$/;
const ISSUE_NUMBER = /^#\s*#(\d+)\b/;
const CONFLICT_REASON = `merge conflict with ${BASE_BRANCH}`;
const REASON_MAX = 200;
const OPEN_FOLLOWUP = '- [ ] ';
const FOLLOWUPS_SHOWN = 10;
export const FOOTER = '🤖 Generated with [Claude Code](https://claude.com/claude-code)';

class UsageError extends Error {}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
export const pendingReviews = () => Object.fromEntries(REVIEWERS.map((name) => [name, 'pending']));
const toIso = (now) => (now instanceof Date ? now.toISOString() : String(now));

function assertJobId(id) {
  if (!JOB_ID.test(id ?? '')) throw new UsageError(`bad job id '${id ?? ''}'\n${USAGE}`);
  return id;
}

function assertPositiveInt(value, name) {
  if (!POSITIVE_INT.test(value ?? '')) throw new UsageError(`bad ${name} '${value ?? ''}'\n${USAGE}`);
  return value;
}

export async function readOptional(file) {
  try {
    return await readFile(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

export async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Writes through a temp file and rename, so a crash never leaves half a board. */
async function writeAtomic(file, text) {
  const temp = `${file}.${process.pid}.tmp`;
  await writeFile(temp, text);
  await rename(temp, file);
}

export async function readBoard(boardFile) {
  const raw = await readOptional(boardFile);
  if (raw === null) return { jobs: [], epics: [] };
  let board;
  try {
    board = JSON.parse(raw);
  } catch (err) {
    throw new Error(`${boardFile} is not valid JSON (${err.message}): fix it by hand`);
  }
  if (!isObject(board) || (board.jobs !== undefined && !Array.isArray(board.jobs))) {
    throw new Error(`${boardFile} must be an object with a "jobs" array: fix it by hand`);
  }
  return board;
}

/**
 * Parses a CLI patch. Only a JSON object is a patch; anything else is refused
 * before the board is read, so the file stays unchanged.
 * @param {string} text
 */
export function parsePatch(text) {
  let patch;
  try {
    patch = JSON.parse(text);
  } catch (err) {
    throw new UsageError(`patch is not valid JSON (${err.message})\n${USAGE}`);
  }
  if (!isObject(patch)) throw new UsageError(`patch must be a JSON object\n${USAGE}`);
  return patch;
}

/**
 * Upserts job `id` in board.json. Top-level patch keys replace the job's keys,
 * `reviews` merges key by key, and `updated` is always `now`. An unknown id is
 * appended with the default job fields. `epics` and every other board key are
 * kept as they are.
 * @param {string} boardFile
 * @param {string} id
 * @param {Record<string, unknown>} patch
 * @param {{ now?: Date|string }} [options]
 * @returns {Promise<Record<string, unknown>>} the job as written
 */
export async function upsertJob(boardFile, id, patch, { now = new Date() } = {}) {
  if (!JOB_ID.test(id ?? '')) throw new Error(`bad job id '${id ?? ''}'`);
  if (!isObject(patch)) throw new Error('patch must be a JSON object');
  if (patch.reviews !== undefined && !isObject(patch.reviews)) throw new Error('patch "reviews" must be a JSON object');
  return withLock(process.env.FACTORY_BOARD_LOCK || BOARD_LOCK, () => writeJob(boardFile, id, patch, toIso(now)));
}

/** The read-modify-write of upsertJob; only called with the board lock held. */
async function writeJob(boardFile, id, patch, updated) {
  const board = await readBoard(boardFile);
  const jobs = board.jobs ?? [];
  const index = jobs.findIndex((job) => isObject(job) && job.id === id);
  const current =
    index === -1
      ? {
          id,
          branch: `factory/${id}`,
          worktree: `.worktrees/${id}`,
          stage: 'intake',
          round: 1,
          checks: 'pending',
          reviews: pendingReviews(),
          reason: '',
          started: updated,
        }
      : jobs[index];
  const job = {
    ...current,
    ...patch,
    id,
    reviews: { ...current.reviews, ...patch.reviews },
    updated,
  };
  const nextJobs = index === -1 ? [...jobs, job] : jobs.map((entry, i) => (i === index ? job : entry));
  await writeAtomic(boardFile, `${JSON.stringify({ ...board, jobs: nextJobs }, null, 2)}\n`);
  return job;
}

/**
 * The verdict of one review file: line 1 only, exact `VERDICT: PASS|CHANGES`.
 * Anything else (empty, lower case, PASSED, verdict on a later line) is CHANGES.
 * @param {string} text
 * @returns {'PASS'|'CHANGES'}
 */
export function parseVerdict(text) {
  const match = VERDICT.exec(text.split('\n', 1)[0]);
  return match ? match[1] : 'CHANGES';
}

/**
 * Chips for the review files in `roundDir`. A missing file adds no key, so its
 * chip keeps its board value, unless that reviewer is in `expected`: a reviewer
 * expected to have returned without a file counts as CHANGES.
 * @param {string} roundDir
 * @param {readonly string[]} [expected]
 * @returns {Promise<{ chips: Record<string, 'PASS'|'CHANGES'>, missing: string[] }>}
 */
export async function readChips(roundDir, expected = []) {
  const entries = await Promise.all(
    REVIEWERS.map(async (name) => [name, await readOptional(join(roundDir, `review-${name}.md`))]),
  );
  const chips = {};
  const missing = [];
  for (const [name, text] of entries) {
    if (text !== null) chips[name] = parseVerdict(text);
    else if (expected.includes(name)) {
      chips[name] = 'CHANGES';
      missing.push(`review-${name}.md`);
    }
  }
  return { chips, missing };
}

/**
 * The title on the first line of an issue file, without its leading `#`s and
 * spaces, and without the `#<n>` issue number that tracker get --md puts there
 * (the board already shows the number).
 */
export function issueTitle(markdown) {
  return markdown
    .split('\n', 1)[0]
    .replace(/^#+\s*(?:#\d+(?:\s+|$))?/, '')
    .replace(/^[#\s]+/, '')
    .trim();
}

/**
 * Splits markdown into `{ title, sections }`, ignoring headings inside code
 * fences. A repeated `## ` heading is merged into its first section, unless
 * `firstOnly` is set: then the later repeats are dropped.
 * @param {string} markdown
 * @param {{ firstOnly?: boolean }} [options]
 */
export function parseMarkdown(markdown, { firstOnly = false } = {}) {
  const sections = new Map();
  let title = null;
  let current = null;
  let inFence = false;
  for (const line of markdown.split('\n')) {
    if (/^\s*(```|~~~)/.test(line)) inFence = !inFence;
    if (!inFence && /^# \S/.test(line) && title === null && current === null) {
      title = line.trim();
      continue;
    }
    if (!inFence && /^#{1,2} \S/.test(line)) {
      current = line.startsWith('## ') ? line.slice(3).trim() : null;
      if (current !== null && sections.has(current) && firstOnly) current = null;
      if (current !== null && !sections.has(current)) sections.set(current, []);
      continue;
    }
    if (current !== null) sections.get(current).push(line);
  }
  const text = new Map([...sections].map(([name, lines]) => [name, lines.join('\n').trim()]));
  return { title, sections: text };
}

/**
 * The PR title: the spec's `# ` line without the hash.
 * @param {string} spec
 */
export function specTitle(spec) {
  const { title } = parseMarkdown(spec);
  if (title === null) throw new Error('spec.md has no "# " title line');
  return title.slice(2).trim();
}

/**
 * PR body from spec.md and build.md: title, Problem, Acceptance criteria, the
 * builder's "Notes for the PR" (when present), the job line and the footer.
 * Scope and builder notes stay out, and so does "Closes #n" (pr.mjs adds it).
 * @param {string} spec
 * @param {string} build
 * @param {string} id
 * @returns {string}
 */
export function buildPrBody(spec, build, id) {
  const { title, sections } = parseMarkdown(spec);
  if (title === null) throw new Error('spec.md has no "# " title line');
  const problem = sections.get('Problem');
  const criteria = sections.get('Acceptance criteria');
  if (problem === undefined) throw new Error('spec.md has no "## Problem" section');
  if (criteria === undefined) throw new Error('spec.md has no "## Acceptance criteria" section');
  const notes = parseMarkdown(build).sections.get('Notes for the PR');
  const parts = [title, `## Problem\n${problem}`, `## Acceptance criteria\n${criteria}`];
  if (notes) parts.push(`## Notes for reviewers\n${notes}`);
  parts.push(`Factory job \`${id}\``, FOOTER);
  return `${parts.join('\n\n')}\n`;
}

const BULLET = /^[-*]\s+/;
const NONE = /^(?:[-*]\s+)?none\.?$/i;

/**
 * The follow-up bullets of a review or decision file: each top-level `- ` or
 * `* ` bullet under the first `## Follow-ups` heading, with indented lines
 * joined and any `[ ]`/`[x]` box stripped. A missing section or `None` is `[]`.
 * @param {string} markdown
 * @returns {string[]}
 */
export function parseFollowups(markdown) {
  const section = parseMarkdown(markdown.replace(/\r\n?/g, '\n'), { firstOnly: true }).sections.get('Follow-ups');
  if (section === undefined || NONE.test(section)) return [];
  const items = [];
  for (const line of section.split('\n')) {
    if (BULLET.test(line)) items.push(line.replace(BULLET, '').replace(/^\[[ xX]\]\s*/, '').trim());
    else if (/^\s+\S/.test(line) && items.length > 0) items[items.length - 1] = `${items.at(-1)} ${line.trim()}`.trim();
  }
  return items.filter((item) => item !== '');
}

/** The highest numbered `round-<N>` folder in `jobDir`, or null when there is none. */
export async function latestRound(jobDir) {
  let names;
  try {
    names = await readdir(jobDir);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
  const rounds = names.flatMap((name) => {
    const match = ROUND_DIR.exec(name);
    return match ? [Number(match[1])] : [];
  });
  return rounds.length === 0 ? null : Math.max(...rounds);
}

/**
 * Appends one job's follow-ups (latest round's reviews, then decision.md) to
 * `followupsFile` as unchecked boxes under a `## <id> — #<n>|local — <date>`
 * heading. A job is collected once: if its heading is already there, or it has
 * no follow-ups, the file is left as it is (and is not created).
 * @param {string} jobDir
 * @param {string} id
 * @param {string} followupsFile
 * @param {{ now?: Date|string }} [options]
 * @returns {Promise<{ skipped: boolean, collected: number }>}
 */
export async function collectFollowups(jobDir, id, followupsFile, { now = new Date() } = {}) {
  if (!JOB_ID.test(id ?? '')) throw new Error(`bad job id '${id ?? ''}'`);
  const existing = await readOptional(followupsFile);
  if (existing !== null && existing.split('\n').some((line) => line.startsWith(`## ${id} `))) {
    return { skipped: true, collected: 0 };
  }
  const round = await latestRound(jobDir);
  const sources = [
    ...(round === null
      ? []
      : REVIEWERS.map((name) => [name, join(jobDir, `round-${round}`, `review-${name}.md`)])),
    ['approver', join(jobDir, 'decision.md')],
  ];
  const lines = [];
  for (const [source, file] of sources) {
    const text = await readOptional(file);
    if (text !== null) lines.push(...parseFollowups(text).map((item) => `${OPEN_FOLLOWUP}(${source}) ${item}`));
  }
  if (lines.length === 0) return { skipped: false, collected: 0 };
  const issue = ISSUE_NUMBER.exec(((await readOptional(join(jobDir, 'issue.md'))) ?? '').split('\n', 1)[0]);
  const heading = `## ${id} — ${issue ? `#${issue[1]}` : 'local'} — ${toIso(now).slice(0, 10)}`;
  const block = `${[heading, ...lines].join('\n')}\n`;
  const prefix = existing === null || existing === '' ? '' : `${existing.replace(/\n*$/, '')}\n\n`;
  await writeAtomic(followupsFile, `${prefix}${block}`);
  return { skipped: false, collected: lines.length };
}

/**
 * Open follow-ups: lines that start with `- [ ] `. A human closes one by
 * ticking it to `- [x] `.
 * @param {string} text
 * @returns {{ count: number, last: string[] }}
 */
export function openFollowups(text) {
  const open = text.split('\n').filter((line) => line.startsWith(OPEN_FOLLOWUP));
  return { count: open.length, last: open.slice(-FOLLOWUPS_SHOWN) };
}

const logLines = (log) => (log.trim() === '' ? [] : log.replace(/\n+$/, '').split('\n'));

function fenceFor(text) {
  const longest = Math.max(0, ...[...text.matchAll(/`+/g)].map((match) => match[0].length));
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Writes JOB/round-<round>/checks.md for one checks run and returns the board
 * result. A non-zero exit with an empty log means flock gave up before
 * checks.sh printed its first line, so it is reported as a lock wait.
 * @param {string} jobDir
 * @param {number|string} round
 * @param {number} code exit code of the checks run
 * @param {string} log full checks output
 * @returns {Promise<'PASS'|'FAIL'>}
 */
export async function writeChecksResult(jobDir, round, code, log) {
  const status = code === 0 ? 'PASS' : 'FAIL';
  const tail = logLines(log).slice(-LOG_TAIL_LINES).join('\n');
  const notes = [];
  if (code === TIMEOUT_EXIT) notes.push(`Checks hit the ${checksCap()} s cap (timeout exit ${TIMEOUT_EXIT}).`);
  else if (code !== 0 && log.trim() === '') notes.push(`checks lock wait exceeded ${CAP_SECONDS} s`);
  const fence = fenceFor(tail);
  const body = [`CHECKS: ${status}`, '', ...notes.flatMap((note) => [note, '']), fence, tail, fence, ''];
  const roundDir = join(jobDir, `round-${round}`);
  await mkdir(roundDir, { recursive: true });
  await writeFile(join(roundDir, 'checks.md'), body.join('\n'));
  return status;
}

/**
 * The checks gate for one round: board `checks`, run the checks in `wt` with
 * the log in JOB/round-<round>/checks.log, write checks.md, set board `checks`.
 * @param {string} id
 * @param {number|string} round
 * @param {{ boardFile: string, jobDir: string, wt: string,
 *   runChecks?: (cwd: string, logFile: string) => Promise<number>, now?: Date|string }} options
 */
export async function runGate(id, round, { boardFile, jobDir, wt, runChecks = runLockedChecks, now }) {
  await upsertJob(boardFile, id, { stage: 'checks' }, { now });
  const roundDir = join(jobDir, `round-${round}`);
  await mkdir(roundDir, { recursive: true });
  const logFile = join(roundDir, 'checks.log');
  const code = await runChecks(wt, logFile);
  const log = (await readOptional(logFile)) ?? '';
  const status = await writeChecksResult(jobDir, round, code, log);
  await upsertJob(boardFile, id, { checks: status }, { now });
  const lines = logLines(log);
  return {
    status,
    code,
    tail: lines.slice(-PRINT_TAIL_LINES),
    failLines: status === 'FAIL' ? lines.filter((line) => FAIL_LINE.test(line)).slice(0, PRINT_FAIL_LINES) : [],
  };
}

/** One line of a failed command's output, at most REASON_MAX characters, or `fallback`. */
export function errorLine(result, fallback) {
  if (result.code === TIMEOUT_EXIT) return `${fallback} hit the ${CAP_SECONDS} s cap`;
  const line = (result.stderr || result.stdout).trim().split('\n', 1)[0].trim();
  return (line === '' ? `${fallback} exited ${result.code}` : line).slice(0, REASON_MAX);
}

/**
 * Merges the base branch from origin into the job worktree. A conflict is aborted,
 * so the worktree is left as it was.
 * @param {string} wt
 * @param {{ run?: typeof runBounded }} [options]
 * @returns {Promise<{ status: 'changed'|'unchanged' } | { status: 'failed', reason: string }>}
 */
export async function syncWithBase(wt, { run = runBounded } = {}) {
  const git = (args) => run('git', args, { cwd: wt });
  const head = async () => (await git(['rev-parse', 'HEAD'])).stdout.trim();
  const before = await head();
  const fetched = await git(['fetch', '-q', 'origin', BASE_BRANCH]);
  if (fetched.code !== 0) return { status: 'failed', reason: errorLine(fetched, 'git fetch') };
  const merged = await git(['merge', '-q', '--no-edit', `origin/${BASE_BRANCH}`]);
  if (merged.code !== 0) {
    const conflicted = (await git(['diff', '--name-only', '--diff-filter=U'])).stdout.split('\n').filter(Boolean);
    const inMerge = (await git(['rev-parse', '-q', '--verify', 'MERGE_HEAD'])).code === 0;
    if (conflicted.length === 0) {
      if (inMerge) await git(['merge', '--abort']);
      return { status: 'failed', reason: errorLine(merged, 'git merge') };
    }
    await git(['merge', '--abort']);
    return { status: 'failed', reason: CONFLICT_REASON };
  }
  return { status: (await head()) === before ? 'unchanged' : 'changed' };
}

/** The last commit of a job that passed the full checks, or null. */
export const checkedCommit = async (jobDir) => (await readOptional(join(jobDir, 'checked-commit')))?.trim() ?? null;

export async function recordChecked(jobDir, commit) {
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'checked-commit'), `${commit}\n`);
}

/**
 * Before a gate. Reviews and the decision count only for the commit they saw, so a
 * reviewed round refuses a new commit, and a new commit sets the old decision aside.
 * @param {string} jobDir
 * @param {number|string} round
 * @param {string} head the commit about to be checked
 */
export async function openGate(jobDir, round, head) {
  if ((await checkedCommit(jobDir)) === head) return;
  const { chips } = await readChips(join(jobDir, `round-${round}`));
  if (Object.keys(chips).length > 0) {
    throw new Error(`round ${round} was already reviewed on another commit: use round ${Number(round) + 1}`);
  }
  const decision = join(jobDir, 'decision.md');
  if (await exists(decision)) await rename(decision, join(jobDir, `decision-before-round-${round}.md`));
}

/** Syncs the base branch, checks the commit unless it was checked before, and merges the pull request. */
async function mergePr(id, { root, jobDir, wt, run, runChecks }) {
  const sync = await syncWithBase(wt, { run });
  if (sync.status === 'failed') return sync.reason;
  const head = (await run('git', ['rev-parse', 'HEAD'], { cwd: wt })).stdout.trim();
  // Not "did the sync change it": a retry after failed checks finds nothing new to sync.
  if (head === '' || head !== (await checkedCommit(jobDir))) {
    await mkdir(jobDir, { recursive: true });
    if ((await runChecks(wt, join(jobDir, 'merge-checks.log'))) !== 0) return `checks failed after syncing ${BASE_BRANCH}`;
    await recordChecked(jobDir, head);
  }
  const branch = `factory/${id}`;
  const pushed = await run('bash', ['factory/push.sh', branch, wt], { cwd: root });
  if (pushed.code !== 0) return errorLine(pushed, 'push.sh');
  const merged = await run(process.execPath, ['factory/pr.mjs', 'merge', branch], { cwd: root });
  if (merged.code === TIMEOUT_EXIT) return `pr.mjs merge hit the ${CAP_SECONDS} s cap (CI outlasted it); run land again`;
  return merged.code === 0 ? null : errorLine(merged, 'pr.mjs merge');
}

/** After the pull request merged. Each step is skipped when it was done before. */
async function cleanUp(id, issues, pr, { root, wt, run }) {
  const branch = `factory/${id}`;
  const hasBranch = await run('git', ['rev-parse', '-q', '--verify', `refs/heads/${branch}`], { cwd: root });
  const steps = [
    ['git', ['pull', '-q', '--ff-only', 'origin', BASE_BRANCH]],
    ...((await exists(wt)) ? [['git', ['worktree', 'remove', wt]]] : []),
    ...(hasBranch.code === 0 ? [['git', ['branch', '-d', branch]]] : []),
    ...issues.map((n) => [process.execPath, ['factory/tracker/index.mjs', 'release', String(n), '--pr', pr]]),
  ];
  for (const [cmd, args] of steps) {
    const result = await run(cmd, args, { cwd: root });
    const label = `${cmd === 'git' ? 'git' : 'tracker'} ${args[cmd === 'git' ? 0 : 1]}`;
    if (result.code !== 0) return `PR merged, then ${errorLine(result, label)}`.slice(0, REASON_MAX);
  }
  return null;
}

/**
 * Merges an approved job (caller holds the merge lock): sync the base branch, checks unless this
 * commit passed them, push.sh, pr.mjs merge, then pull the base branch, remove the worktree and
 * branch, and tracker release. Board `merged`, or on any failure board `needs-human`
 * plus tracker needs-human. Follow-ups are collected either way. The board remembers
 * a merged pull request (`prMerged`), so a second call only finishes the clean-up.
 * @param {string} id
 * @param {string} n the issue told about a failure
 * @param {string} pr
 * @param {{ root: string, boardFile: string, jobDir: string, wt: string, followupsFile: string,
 *   run?: typeof runBounded, runChecks?: (cwd: string, logFile: string) => Promise<number>, now?: Date|string,
 *   issues?: Array<string|number> }} options `issues` are closed after the merge; by default `n`
 * @returns {Promise<0|1>}
 */
export async function mergeJob(id, n, pr, options) {
  const { root, boardFile, jobDir, followupsFile, run = runBounded, runChecks = runLockedChecks, now, issues = [n] } = options;
  let reason = null;
  try {
    const known = ((await readBoard(boardFile)).jobs ?? []).find((job) => job.id === id);
    if (!known?.prMerged) {
      reason = await mergePr(id, { ...options, run, runChecks });
      if (reason === null) await upsertJob(boardFile, id, { prMerged: true }, { now });
    }
    reason ??= await cleanUp(id, issues, pr, { ...options, run });
  } catch (err) {
    reason = String(err.message).split('\n', 1)[0].slice(0, REASON_MAX);
  }
  if (reason === null) {
    const job = await upsertJob(boardFile, id, { stage: 'merged', reason: '' }, { now });
    await collectFollowups(jobDir, id, followupsFile, { now });
    console.log(summary(job));
    console.log(`merged ${pr}`);
    return 0;
  }
  const job = await upsertJob(boardFile, id, { stage: 'needs-human', reason }, { now });
  const tracker = await run(process.execPath, ['factory/tracker/index.mjs', 'needs-human', n, `${reason}. PR: ${pr}`], {
    cwd: root,
  }).catch((err) => ({ code: 1, stdout: '', stderr: String(err.message) }));
  if (tracker.code !== 0) console.error(`tracker needs-human failed: ${errorLine(tracker, 'tracker needs-human')}`);
  await collectFollowups(jobDir, id, followupsFile, { now });
  console.log(summary(job));
  return 1;
}

async function locations() {
  const { FACTORY_BOARD, FACTORY_JOBS, FACTORY_WORKTREES, FACTORY_FOLLOWUPS } = process.env;
  const root = FACTORY_BOARD && FACTORY_JOBS && FACTORY_WORKTREES && FACTORY_FOLLOWUPS ? null : await repoRoot();
  return {
    root,
    boardFile: FACTORY_BOARD || join(root, 'factory', 'board.json'),
    jobsDir: FACTORY_JOBS || join(root, 'factory', 'jobs'),
    worktreesDir: FACTORY_WORKTREES || join(root, '.worktrees'),
    followupsFile: FACTORY_FOLLOWUPS || join(root, 'factory', 'followups.md'),
  };
}

const summary = (job) =>
  `${job.id} stage=${job.stage} round=${job.round} checks=${job.checks} reviews=${JSON.stringify(job.reviews)} reason=${job.reason ?? ''}`;

/** Loaded on use: job-land.mjs imports this file. */
const loadLand = () => import('./job-land.mjs');

/** `start` and `land` move the base branch and shared branches, so only one of them runs at a time. */
async function withMergeLock(fn) {
  const { RefusedError } = await loadLand();
  try {
    return await withLock(process.env.FACTORY_MERGE_LOCK || MERGE_LOCK, fn);
  } catch (err) {
    if (err instanceof RefusedError) console.error(`refusing: ${err.message}`);
    else if (err instanceof LockWaitError) console.error(`merge lock wait exceeded ${CAP_SECONDS} s`);
    else throw err;
    return err instanceof RefusedError ? 2 : 1;
  }
}

async function start(id, n) {
  const { startJob } = await loadLand();
  const places = await locations();
  return withMergeLock(async () => {
    const job = await startJob(id, n, { ...places, root: places.root ?? (await repoRoot()) });
    console.log(summary(job));
    console.log(`base ${job.epicJob ? `factory/${job.epicJob}` : BASE_BRANCH}`);
  });
}

async function land(id, ownerApproved) {
  const { landJob } = await loadLand();
  const places = await locations();
  return withMergeLock(async () => {
    const { code, job } = await landJob(id, { ...places, root: places.root ?? (await repoRoot()), ownerApproved });
    console.log(summary(job));
    if (job.pr) console.log(job.pr);
    return code;
  });
}

async function chips(id, round, expected) {
  const { boardFile, jobsDir } = await locations();
  const { chips: found, missing } = await readChips(join(jobsDir, id, `round-${round}`), expected);
  for (const file of missing) console.log(`missing round-${round}/${file}: chip set to CHANGES`);
  if (Object.keys(found).length === 0) return console.log(`${id}: no review files in round-${round}; board unchanged`);
  console.log(summary(await upsertJob(boardFile, id, { reviews: found })));
}

async function gate(id, round) {
  const { boardFile, jobsDir, worktreesDir } = await locations();
  const wt = join(worktreesDir, id);
  if (!(await exists(wt))) {
    console.error(`refusing: worktree ${wt} does not exist`);
    return 2;
  }
  const jobDir = join(jobsDir, id);
  const head = (await mustRun('git', ['rev-parse', 'HEAD'], { cwd: wt })).trim();
  await openGate(jobDir, round, head);
  const result = await runGate(id, round, { boardFile, jobDir, wt });
  if (result.status === 'PASS') {
    // `land` accepts only this commit.
    await recordChecked(jobDir, head);
    await upsertJob(boardFile, id, { stage: 'review', reviews: pendingReviews() });
  }
  console.log(`CHECKS: ${result.status}`);
  for (const line of result.tail) console.log(line);
  if (result.failLines.length > 0) {
    console.log('-- failures:');
    for (const line of result.failLines) console.log(line);
  }
  return result.status === 'PASS' ? 0 : 1;
}

async function readStdin() {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) text += chunk;
  return text;
}

async function collect(id) {
  const { jobsDir, followupsFile } = await locations();
  const result = await collectFollowups(join(jobsDir, id), id, followupsFile);
  console.log(result.skipped ? `${id}: already collected; unchanged` : `${id}: collected ${result.collected} follow-ups`);
}

async function followups() {
  const { followupsFile } = await locations();
  const { count, last } = openFollowups((await readOptional(followupsFile)) ?? '');
  console.log(`Open follow-ups: ${count}`);
  for (const line of last) console.log(line);
}

async function main([command, id, arg, ...rest]) {
  const commands = new Set(['start', 'board', 'chips', 'gate', 'land', 'collect-followups']);
  if (command === 'followups') {
    if (id !== undefined) throw new UsageError(USAGE);
    return followups();
  }
  const maxRest = command === 'chips' ? REVIEWERS.length : 0;
  if (!commands.has(command) || rest.length > maxRest) throw new UsageError(USAGE);
  assertJobId(id);
  switch (command) {
    case 'collect-followups':
      if (arg !== undefined) throw new UsageError(USAGE);
      return collect(id);
    case 'start':
      return start(id, assertPositiveInt(arg, 'issue number'));
    case 'board': {
      if (arg === undefined) throw new UsageError(USAGE);
      const text = arg === '-' ? await readStdin() : arg;
      if (text.trim() === '') throw new UsageError(`empty patch\n${USAGE}`);
      const patch = parsePatch(text);
      const { boardFile } = await locations();
      return console.log(summary(await upsertJob(boardFile, id, patch)));
    }
    case 'land':
      if (arg !== undefined && arg !== '--owner-approved') throw new UsageError(USAGE);
      return land(id, arg !== undefined);
    case 'chips': {
      const unknown = rest.find((name) => !REVIEWERS.includes(name));
      if (unknown !== undefined) throw new UsageError(`unknown reviewer '${unknown}'\n${USAGE}`);
      return chips(id, assertPositiveInt(arg, 'round'), rest);
    }
    default:
      return gate(id, assertPositiveInt(arg, 'round'));
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then(
    (code) => {
      if (typeof code === 'number') process.exitCode = code;
    },
    (err) => {
      console.error(err.message);
      process.exitCode = err instanceof UsageError ? 2 : 1;
    },
  );
}
