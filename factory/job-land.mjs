// The start and the end of an issue job, behind `job.mjs start` and `job.mjs land`.
// This is the only place that knows the rule: one epic, one
// branch, one pull request. A caller gives a job id; whether the issue is a task of
// an epic, which branch it is cut from and where its commits go is decided here.
//
//   standalone issue   cut from the base branch, own pull request, merged into it
//   task of an epic    cut from factory/<NNN>-epic-<e>, commits go into that branch,
//                      never pushed and never given a pull request of its own
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  FOOTER,
  buildPrBody,
  checkedCommit,
  collectFollowups,
  errorLine,
  exists,
  issueTitle,
  latestRound,
  mergeJob,
  parseMarkdown,
  pendingReviews,
  readBoard,
  readChips,
  readOptional,
  recordChecked,
  specTitle,
  syncWithBase,
  upsertJob,
} from './job.mjs';
import { BASE_BRANCH } from './config.mjs';
import { runBounded, runChecks as runLockedChecks } from './job-run.mjs';
import { epicPrBody } from './pr.mjs';

const TRACKER = 'factory/tracker/index.mjs';
const PR_TOOL = 'factory/pr.mjs';
const PR_NUMBER = /^https:\/\/\S+\/pull\/(\d+)$/;
const REASON_MAX = 200;
/** GitHub refuses a pull request text over 65,536 characters. */
const BODY_MAX = 60_000;
/** `tracker children` returns one page of this size, so a full page may hide tasks. */
const CHILDREN_PAGE = 30;
/** Waiting for the owner, but its commits are in the epic branch. */
const LANDED_REASON = 'in the epic branch';

/** Exit codes of `job.mjs land`. */
export const LAND = { done: 0, needsHuman: 1, usage: 2, backToBuilder: 3 };

/** A precondition is not met. Nothing was changed. */
export class RefusedError extends Error {}

/**
 * Where a job's files live, and how to run commands.
 * @typedef {{ root: string, boardFile: string, jobsDir: string, worktreesDir: string, followupsFile: string,
 *   run?: typeof runBounded, runChecks?: (cwd: string, logFile: string) => Promise<number> }} Places
 */

function toolsFor({ root, run = runBounded }) {
  const must = async (cmd, args, cwd = root) => {
    const result = await run(cmd, args, { cwd });
    if (result.code !== 0) throw new Error(errorLine(result, `${cmd} ${args.slice(0, 2).join(' ')}`));
    return result.stdout.trim();
  };
  return {
    git: (args, cwd) => must('git', args, cwd),
    tryGit: (args, cwd) => run('git', args, { cwd }),
    tracker: (...args) => must(process.execPath, [TRACKER, ...args.map(String)]),
    pr: (...args) => must(process.execPath, [PR_TOOL, ...args.map(String)]),
    push: (branch, wt) => must('bash', ['factory/push.sh', branch, wt]),
    editPr: (number, title, bodyFile) =>
      must('gh', [
        'api', '-X', 'PATCH', `repos/{owner}/{repo}/pulls/${number}`,
        '-f', `title=${title}`, '-F', `body=@${bodyFile}`, '--silent',
      ]),
  };
}

const boardJobs = async (boardFile) => (await readBoard(boardFile)).jobs ?? [];

/** The job id of the epic's branch, or null when no task of it has started since its last merge. */
async function findEpicJob(tools, epic) {
  const branches = await tools.git(['for-each-ref', '--format=%(refname:lstrip=2)', 'refs/heads/factory']);
  const name = new RegExp(`^factory/(\\d{3}-epic-${epic})$`);
  const found = branches.split('\n').flatMap((branch) => name.exec(branch)?.[1] ?? []);
  if (found.length > 1) throw new RefusedError(`epic #${epic} has ${found.length} branches (${found.join(', ')}): keep one`);
  return found[0] ?? null;
}

/** The next free `NNN`, counting the job that is starting now. */
async function nextNumber(jobsDir, id) {
  const names = await readdir(jobsDir);
  const highest = Math.max(...[id, ...names].map((name) => Number(/^(\d{3})-/.exec(name)?.[1] ?? 0)));
  if (highest >= 999) throw new RefusedError('no job number left after 999');
  return String(highest + 1).padStart(3, '0');
}

/**
 * A blocker of an epic task stays open until the epic merges, so an open blocker
 * is fine once its commits are in the epic branch, and only then.
 */
function assertBlockersLanded(task, epicJob, jobs) {
  const missing = task.blockedBy.filter(
    (blocker) =>
      blocker.state === 'open' &&
      !jobs.some((job) => job.issue === blocker.number && epicJob !== null && job.landedIn === epicJob),
  );
  if (missing.length > 0) {
    throw new RefusedError(`blocked by ${missing.map(({ number }) => `#${number}`).join(', ')}, not in the epic branch yet`);
  }
}

async function preflight(tools) {
  if ((await tools.git(['status', '--porcelain'])) !== '') throw new RefusedError('the working tree is not clean');
  const branch = await tools.git(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (branch !== BASE_BRANCH) throw new RefusedError(`the main checkout is on '${branch}', not '${BASE_BRANCH}'`);
  await tools.git(['fetch', '-q', 'origin']);
  await tools.git(['pull', '-q', '--ff-only', 'origin', BASE_BRANCH]);
  if ((await tools.git(['rev-list', '--count', `origin/${BASE_BRANCH}..${BASE_BRANCH}`])) !== '0') {
    throw new RefusedError(`local ${BASE_BRANCH} is ahead of origin/${BASE_BRANCH}: push or reset it first`);
  }
}

/** The epic's branch, worktree, job folder and board entry; reused when they exist. */
async function openEpic(tools, task, id, { root, boardFile, jobsDir, worktreesDir, run }) {
  const epic = task.parentIssue;
  const epicJob = (await findEpicJob(tools, epic.number)) ?? `${await nextNumber(jobsDir, id)}-epic-${epic.number}`;
  const entry = (await boardJobs(boardFile)).find((job) => job.id === epicJob);
  if (entry?.prMerged) throw new RefusedError(`${epicJob} is merged but not cleaned up: run land ${epicJob} first`);
  const wt = join(worktreesDir, epicJob);
  const branch = `factory/${epicJob}`;
  if (!(await exists(wt))) {
    const known = (await tools.tryGit(['rev-parse', '-q', '--verify', `refs/heads/${branch}`], root)).code === 0;
    await tools.git(['worktree', 'add', '-q', ...(known ? [wt, branch] : ['-b', branch, wt, BASE_BRANCH])]);
  }
  await mkdir(join(jobsDir, epicJob), { recursive: true });
  // A closed blocker was finished outside this epic, so its code is in the base branch.
  if (task.blockedBy.some((blocker) => blocker.state !== 'open')) {
    const sync = await syncWithBase(wt, { run });
    if (sync.status === 'failed') throw new RefusedError(`${epicJob}: ${sync.reason}. Resolve it in ${wt}`);
  }
  if (entry?.kind !== 'epic') {
    await upsertJob(boardFile, epicJob, { kind: 'epic', title: epic.title, issue: epic.number, pr: null, stage: 'build' });
  }
  return epicJob;
}

/**
 * Starts issue `n` as job `id`: preflight on the base branch, claim in the tracker, issue.md,
 * worktree, `JOB/base` (what every diff compares with) and the board. The caller
 * holds the merge lock, because this fast-forwards the base branch.
 * @param {string} id
 * @param {string} n
 * @param {Places} places
 */
export async function startJob(id, n, places) {
  const { boardFile, jobsDir, worktreesDir } = places;
  const tools = toolsFor(places);
  const wt = join(worktreesDir, id);
  if (await exists(wt)) throw new RefusedError(`worktree ${wt} already exists`);
  await preflight(tools);
  const task = JSON.parse(await tools.tracker('get', n));
  const epic = task.parentIssue ?? null;
  if (epic) assertBlockersLanded(task, await findEpicJob(tools, epic.number), await boardJobs(boardFile));

  await mkdir(jobsDir, { recursive: true });
  await mkdir(worktreesDir, { recursive: true });
  const epicJob = epic ? await openEpic(tools, task, id, places) : null;
  await tools.tracker('start', n);
  const issue = `${await tools.tracker('get', n, '--md')}\n`;
  const jobDir = join(jobsDir, id);
  await mkdir(jobDir, { recursive: true });
  const base = epicJob ? `factory/${epicJob}` : BASE_BRANCH;
  await tools.git(['worktree', 'add', '-q', '-b', `factory/${id}`, wt, base]);
  await writeFile(join(jobDir, 'issue.md'), issue);
  await writeFile(join(jobDir, 'base'), `${base}\n`);
  return upsertJob(boardFile, id, {
    title: issueTitle(issue),
    issue: Number(n),
    epicJob,
    pr: null,
    stage: 'intake',
    round: 1,
    checks: 'pending',
    reviews: pendingReviews(),
    reason: '',
  });
}

/** The approver's decision, as one line of plain text for the board and the tracker. */
function parseDecision(text) {
  const [verdict, ...rest] = (text ?? '').split('\n').map((line) => line.trim());
  if (verdict !== 'APPROVE' && verdict !== 'ESCALATE') throw new RefusedError('decision.md does not start with APPROVE or ESCALATE');
  const reason = rest.map((line) => line.replace(/^Reason:\s*/i, '')).find((line) => line !== '') ?? 'no reason given';
  return { approved: verdict === 'APPROVE', reason: reason.slice(0, REASON_MAX) };
}

/** Throws unless the latest round's checks, four reviews and decision allow this exact commit to land. */
async function readyToLand(tools, id, jobDir, wt) {
  const round = await latestRound(jobDir);
  if (round === null) throw new RefusedError(`${id} has no round folder`);
  const roundDir = join(jobDir, `round-${round}`);
  const checks = (await readOptional(join(roundDir, 'checks.md'))) ?? '';
  if (checks.split('\n', 1)[0] !== 'CHECKS: PASS') throw new RefusedError(`round-${round}/checks.md is not CHECKS: PASS`);
  const { chips } = await readChips(roundDir, Object.keys(pendingReviews()));
  const open = Object.keys(chips).filter((name) => chips[name] !== 'PASS');
  if (open.length > 0) throw new RefusedError(`round-${round} reviews are not PASS: ${open.join(', ')}`);
  if ((await tools.git(['status', '--porcelain'], wt)) !== '') throw new RefusedError(`${wt} has uncommitted changes`);
  if ((await tools.git(['rev-parse', 'HEAD'], wt)) !== (await checkedCommit(jobDir))) {
    throw new RefusedError(`the branch changed after the round-${round} checks: run the gate again`);
  }
  return parseDecision(await readOptional(join(jobDir, 'decision.md')));
}

async function handToOwner(tools, id, issue, reason, url, { boardFile, jobsDir, followupsFile }) {
  const job = await upsertJob(boardFile, id, { stage: 'needs-human', reason: reason.slice(0, REASON_MAX) });
  await tools.tracker('needs-human', issue, `${reason}${url ? `. PR: ${url}` : ''}`);
  await collectFollowups(join(jobsDir, id), id, followupsFile);
  return { code: LAND.needsHuman, job };
}

async function openPr(tools, id, issue, title, bodyFile, ...flags) {
  const out = await tools.pr('open', `factory/${id}`, issue, title, bodyFile, ...flags);
  const url = out.split('\n').at(-1)?.trim() ?? '';
  if (!PR_NUMBER.test(url)) throw new Error(`pr.mjs open printed no PR URL: ${out.slice(0, REASON_MAX)}`);
  return url;
}

async function mergeStandalone(job, url, places) {
  const { boardFile, jobsDir, worktreesDir } = places;
  const options = { ...places, jobDir: join(jobsDir, job.id), wt: join(worktreesDir, job.id) };
  const code = await mergeJob(job.id, String(job.issue), url, options);
  return { code, job: (await boardJobs(boardFile)).find(({ id }) => id === job.id) };
}

async function landStandalone(tools, job, decision, places) {
  const { boardFile, jobsDir, worktreesDir } = places;
  const jobDir = join(jobsDir, job.id);
  const wt = join(worktreesDir, job.id);
  const spec = await readOptional(join(jobDir, 'spec.md'));
  const build = (await readOptional(join(jobDir, 'build.md'))) ?? '';
  const bodyFile = join(jobDir, 'pr-body.md');
  // A fix job has no spec; its body is the note the orchestrator wrote.
  await writeFile(bodyFile, spec === null ? `${job.title}\n\n${build.trim()}\n\n${FOOTER}\n` : buildPrBody(spec, build, job.id));
  await tools.push(`factory/${job.id}`, wt);
  const url = await openPr(tools, job.id, job.issue, spec === null ? job.title : specTitle(spec), bodyFile);
  await upsertJob(boardFile, job.id, { pr: url });
  if (!decision.approved) {
    await tools.pr('ready', `factory/${job.id}`);
    return handToOwner(tools, job.id, job.issue, decision.reason, url, places);
  }
  return mergeStandalone(job, url, places);
}

/** What the epic's pull request says about one task. */
async function taskSection(job, jobsDir) {
  const read = async (file) => parseMarkdown((await readOptional(join(jobsDir, job.id, file))) ?? '').sections;
  const [spec, build] = await Promise.all([read('spec.md'), read('build.md')]);
  const problem = spec.get('Problem')?.split('\n\n', 1)[0];
  return [
    `### #${job.issue} ${job.title}`,
    problem,
    build.get('Notes for the PR'),
    job.needsOwner === false ? null : `**Needs the owner:** ${job.escalation || 'no recorded approval'}`,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/** Opens the epic's one pull request, or brings its text up to date. */
async function publishEpic(tools, epic, tasks, { boardFile, jobsDir }) {
  const sections = await Promise.all(tasks.map((task) => taskSection(task, jobsDir)));
  const intro = `Tasks of epic #${epic.issue} in this branch: ${tasks.map((task) => `#${task.issue}`).join(', ')}.`;
  const full = [intro, ...sections].join('\n\n');
  const shown = full.length > BODY_MAX ? `${full.slice(0, BODY_MAX)}\n\n(Shortened. The issues hold the rest.)` : full;
  const text = `${shown}\n\n${FOOTER}\n`;
  const bodyFile = join(jobsDir, epic.id, 'pr-body.md');
  await writeFile(bodyFile, text);
  const url = await openPr(tools, epic.id, epic.issue, epic.title, bodyFile, '--epic');
  const editFile = join(jobsDir, epic.id, 'pr-body-edit.md');
  await writeFile(editFile, epicPrBody(epic.issue, text));
  await tools.editPr(PR_NUMBER.exec(url)[1], epic.title, editFile);
  await upsertJob(boardFile, epic.id, { pr: url });
  return url;
}

/**
 * Brings the epic branch into the task when it moved since the task's gate, and
 * checks the result. Returns a reason when the builder has to fix it.
 */
async function catchUp(tools, job, base, { jobsDir, worktreesDir, runChecks = runLockedChecks }) {
  const wt = join(worktreesDir, job.id);
  const before = await tools.git(['rev-parse', 'HEAD'], wt);
  const merged = await tools.tryGit(['merge', '-q', '--no-edit', base], wt);
  if (merged.code !== 0) {
    await tools.tryGit(['merge', '--abort'], wt);
    return `merge conflict with ${base}`;
  }
  const head = await tools.git(['rev-parse', 'HEAD'], wt);
  if (head === before) return null;
  const jobDir = join(jobsDir, job.id);
  if ((await runChecks(wt, join(jobDir, 'merge-checks.log'))) !== 0) return `checks failed after merging ${base}`;
  // So that a second `land`, after a failed push for example, knows this commit was checked.
  await recordChecked(jobDir, head);
  return null;
}

const landedTasks = async (boardFile, epicJob) => (await boardJobs(boardFile)).filter((job) => job.landedIn === epicJob);

/** Whether the base branch on the code host already holds everything on the task's branch. */
async function isInBase(tools, id, root) {
  await tools.git(['fetch', '-q', 'origin', BASE_BRANCH]);
  return (await tools.tryGit(['merge-base', '--is-ancestor', `factory/${id}`, `origin/${BASE_BRANCH}`], root)).code === 0;
}

/** What stays behind when `land` failed after the task's commits reached the epic branch. */
async function removeLeftovers(tools, task, { root, worktreesDir }) {
  const wt = join(worktreesDir, task.id);
  if (!(await exists(wt)) || !(await isInBase(tools, task.id, root))) return;
  await tools.git(['worktree', 'remove', wt]);
  await tools.git(['branch', '-d', `factory/${task.id}`]);
}

/**
 * The owner may merge an epic while one of its tasks is still being built. That
 * branch takes no more commits, so the task moves to a new branch of the epic.
 */
async function withOpenEpic(tools, job, places) {
  const { boardFile, jobsDir } = places;
  const epic = (await boardJobs(boardFile)).find(({ id }) => id === job.epicJob);
  if (!epic.prMerged) return job;
  const task = { parentIssue: { number: epic.issue, title: epic.title }, blockedBy: [] };
  const epicJob = await openEpic(tools, task, job.id, places);
  await writeFile(join(jobsDir, job.id, 'base'), `factory/${epicJob}\n`);
  return upsertJob(boardFile, job.id, { epicJob });
}

async function landInEpic(tools, started, decision, places) {
  const { boardFile, jobsDir, worktreesDir, followupsFile } = places;
  const job = await withOpenEpic(tools, started, places);
  const base = `factory/${job.epicJob}`;
  const epicWt = join(worktreesDir, job.epicJob);
  const back = await catchUp(tools, job, base, places);
  if (back !== null) {
    return { code: LAND.backToBuilder, job: await upsertJob(boardFile, job.id, { stage: 'build', checks: 'FAIL', reason: back }) };
  }
  await tools.git(['merge', '-q', '--ff-only', `factory/${job.id}`], epicWt);
  await recordChecked(join(jobsDir, job.epicJob), await tools.git(['rev-parse', 'HEAD'], epicWt));
  await tools.push(base, epicWt);
  // The verdict is kept apart from its text, so that an empty reason is never an approval.
  const verdict = { needsOwner: !decision.approved, escalation: decision.approved ? '' : decision.reason };
  await upsertJob(boardFile, job.id, { landedIn: job.epicJob, ...verdict });
  const epic = (await boardJobs(boardFile)).find(({ id }) => id === job.epicJob);
  const url = await publishEpic(tools, epic, await landedTasks(boardFile, job.epicJob), places);
  const landed = await upsertJob(boardFile, job.id, { pr: url, stage: 'approve', reason: LANDED_REASON });
  await collectFollowups(join(jobsDir, job.id), job.id, followupsFile);
  await tools.git(['worktree', 'remove', join(worktreesDir, job.id)]);
  // From the epic worktree: `-d` compares with its HEAD, which holds the task's commits.
  await tools.git(['branch', '-d', `factory/${job.id}`], epicWt);
  return { code: LAND.done, job: landed };
}

/** The epic's issues that are neither closed, nor rejected, nor in its branch. */
async function openTasks(tools, epic, tasks, boardFile) {
  const children = JSON.parse(await tools.tracker('children', epic.issue));
  if (children.length >= CHILDREN_PAGE) return ['more tasks than the tracker lists: check by hand'];
  const jobs = await boardJobs(boardFile);
  const settled = new Set([
    ...tasks.map((task) => task.issue),
    ...jobs.filter((job) => job.stage === 'rejected').map((job) => job.issue),
  ]);
  return children.filter((child) => child.state === 'open' && !settled.has(child.number)).map((child) => `#${child.number}`);
}

/**
 * Merges the epic when every task is in its branch and none needs the owner, or
 * when the owner approved it as it is. Returns null while tasks are still open.
 */
async function finishEpic(tools, epicJob, ownerApproved, places) {
  const { boardFile, jobsDir, worktreesDir } = places;
  const epic = (await boardJobs(boardFile)).find(({ id }) => id === epicJob);
  const tasks = await landedTasks(boardFile, epicJob);
  if (!epic?.pr || tasks.length === 0) throw new RefusedError(`${epicJob} has no landed task`);
  if (!ownerApproved && !epic.prMerged) {
    const open = await openTasks(tools, epic, tasks, boardFile);
    if (open.length > 0) {
      console.log(`${epicJob}: still open: ${open.join(', ')}`);
      return null;
    }
    const escalated = tasks.filter((task) => task.needsOwner !== false);
    if (escalated.length > 0) {
      await tools.pr('ready', `factory/${epicJob}`);
      const reasons = escalated.map((task) => `#${task.issue}: ${task.escalation || 'no recorded approval'}`).join('; ');
      return handToOwner(tools, epicJob, epic.issue, reasons, epic.pr, places);
    }
  }
  // Closing the last task closes the epic, so only the tasks are closed here.
  const code = await mergeJob(epicJob, String(epic.issue), epic.pr, {
    ...places,
    jobDir: join(jobsDir, epicJob),
    wt: join(worktreesDir, epicJob),
    issues: tasks.map((task) => task.issue),
  });
  if (code === 0) {
    for (const task of tasks) {
      await removeLeftovers(tools, task, places);
      await upsertJob(boardFile, task.id, { stage: 'merged', reason: '' });
    }
  }
  return { code, job: (await boardJobs(boardFile)).find(({ id }) => id === epicJob) };
}

/** The task's outcome, unless landing it also finished its epic. */
async function landTask(tools, job, decision, places) {
  const { root, boardFile, worktreesDir } = places;
  const epic = (await boardJobs(boardFile)).find(({ id }) => id === job.epicJob);
  const isLanded =
    job.landedIn === job.epicJob &&
    (!(await exists(join(worktreesDir, job.id))) || (epic.prMerged && (await isInBase(tools, job.id, root))));
  const landed = isLanded ? { code: LAND.done, job } : await landInEpic(tools, job, decision, places);
  if (landed.code !== LAND.done) return landed;
  return (await finishEpic(tools, landed.job.epicJob, false, places)) ?? landed;
}

/**
 * Lands a job whose checks, reviews and decision are done. A standalone issue gets
 * its pull request here and is merged, or handed to the owner. A task of an epic
 * goes into the epic branch either way, and the last one finishes the epic. The
 * caller holds the merge lock. Running it again after a failure continues it.
 * @param {string} id a job, or an epic's own job once the owner approved it
 * @param {Places & { ownerApproved?: boolean }} options
 * @returns {Promise<{ code: number, job: Record<string, unknown> }>}
 */
export async function landJob(id, { ownerApproved = false, ...places }) {
  const { boardFile, jobsDir, worktreesDir } = places;
  const tools = toolsFor(places);
  const job = (await boardJobs(boardFile)).find((entry) => entry.id === id);
  if (!job?.issue) throw new RefusedError(`${id} is not an issue job on the board`);
  const isEpic = job.kind === 'epic';
  if (job.stage === 'merged' && !isEpic) throw new RefusedError(`${id} is already merged`);
  if (job.prMerged && !isEpic) return mergeStandalone(job, job.pr, places);
  const alreadyLanded = Boolean(job.landedIn) && !(await exists(join(worktreesDir, id)));
  let decision = { approved: true, reason: '' };
  if (!isEpic && !alreadyLanded) {
    decision = await readyToLand(tools, id, join(jobsDir, id), join(worktreesDir, id));
    if (ownerApproved) decision = { ...decision, approved: true };
  }
  try {
    if (isEpic) return (await finishEpic(tools, id, ownerApproved, places)) ?? { code: LAND.done, job };
    return job.epicJob ? await landTask(tools, job, decision, places) : await landStandalone(tools, job, decision, places);
  } catch (err) {
    if (err instanceof RefusedError) throw err;
    const reason = String(err.message).split('\n', 1)[0].slice(0, REASON_MAX);
    return handToOwner(tools, id, job.issue, reason, job.pr, places);
  }
}
