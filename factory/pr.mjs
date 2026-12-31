#!/usr/bin/env node
// Pull-request helper for factory job branches (GitHub is the code host).
// Only factory/NNN-slug branches are accepted, and merge waits for CI.
//   node factory/pr.mjs open  <branch> <issueNumber> <title> <bodyFile> [--epic]
//                                                                          draft PR "Closes #n" ("Part of #n" with --epic); prints URL
//   node factory/pr.mjs url   <branch>                                     prints PR URL (or nothing)
//   node factory/pr.mjs ready <branch>                                     mark ready for review
//   node factory/pr.mjs merge <branch>                                     wait for CI green, merge, delete remote branch
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { BASE_BRANCH, CI_WORKFLOW } from './config.mjs';
import { ghRunner } from './tracker/github.mjs';

const BRANCH = /^factory\/[0-9]{3}-[a-z0-9-]+$/;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// opts are forwarded to ghRunner; read-only calls pass { idempotent: true } so
// they also retry on dropped connections. Writes keep the safe default.
export async function gh(args, opts) {
  return (await ghRunner(args, opts)).trim();
}

export function assertBranch(branch) {
  if (!BRANCH.test(branch ?? '')) throw new Error(`refusing: '${branch}' is not a factory/<NNN-slug> branch`);
  return branch;
}

export function prBody(issueNumber, body) {
  return `Closes #${issueNumber}\n\n${body.trim()}\n\n---\n_Opened by the software factory._\n`;
}

/** An epic may merge while some of its tasks are open, so its PR must not close it; `tracker release` does. */
export function epicPrBody(issueNumber, body) {
  return prBody(issueNumber, body).replace(/^Closes /, 'Part of ');
}

async function view(branch) {
  try {
    return JSON.parse(await gh(['pr', 'view', branch, '--json', 'url,isDraft,state,number'], { idempotent: true }));
  } catch {
    return null;
  }
}

/** Runs that never ran the checks: a draft's skipped run, or one a newer run replaced. */
const NOT_A_RESULT = new Set(['skipped', 'cancelled']);

/**
 * Waits until the CI workflow has passed on the pull request's head commit and returns
 * that commit. Throws if CI fails, does not start or does not finish in time.
 *
 * Reads the workflow runs, not `gh pr checks`: a draft's skipped run sits on the
 * same commit and `gh pr checks` reports it as fine, so a merge straight after
 * `gh pr ready` could go through before the real run exists.
 *
 * totalMs stays under job.mjs's 600 s cap so this error is the one reported.
 */
export async function waitForCi(
  branch,
  { run = gh, wait = sleep, now = Date.now, pollMs = 10_000, startMs = 180_000, totalMs = 540_000 } = {},
) {
  const sha = await run(['pr', 'view', branch, '--json', 'headRefOid', '--jq', '.headRefOid'], { idempotent: true });
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`could not read the head commit of ${branch}`);
  const started = now();
  for (;;) {
    const runs = JSON.parse(
      await run(
        ['run', 'list', '--workflow', CI_WORKFLOW, '--event', 'pull_request', '--commit', sha, '--json', 'databaseId,headSha,status,conclusion,url'],
        { idempotent: true },
      ),
    );
    const [latest] = runs
      .filter((r) => r.headSha === sha && !NOT_A_RESULT.has(r.conclusion))
      .sort((a, b) => b.databaseId - a.databaseId);
    if (latest?.status === 'completed') {
      if (latest.conclusion === 'success') return sha;
      throw new Error(`CI ${latest.conclusion} for ${branch} at ${sha.slice(0, 8)}: ${latest.url}`);
    }
    const waited = now() - started;
    if (!latest && waited >= startMs) throw new Error(`CI did not start for ${branch} at ${sha.slice(0, 8)}; not merging`);
    if (waited >= totalMs) throw new Error(`CI did not finish in time for ${branch}; re-run merge: ${latest?.url ?? 'no run yet'}`);
    await wait(pollMs);
  }
}

async function main([command, branch, ...args]) {
  assertBranch(branch);
  switch (command) {
    case 'open': {
      const existing = await view(branch);
      if (existing && existing.state === 'OPEN') return console.log(existing.url);
      const [issueNumber, title, bodyFile, flag] = args;
      if (!/^\d+$/.test(issueNumber ?? '') || !title || !bodyFile || (flag !== undefined && flag !== '--epic')) {
        throw new Error('usage: open <branch> <issueNumber> <title> <bodyFile> [--epic]');
      }
      const body = (flag ? epicPrBody : prBody)(issueNumber, await readFile(bodyFile, 'utf8'));
      return console.log(await gh(['pr', 'create', '--draft', '--base', BASE_BRANCH, '--head', branch, '--title', title, '--body', body]));
    }
    case 'url': {
      const pr = await view(branch);
      return pr && console.log(pr.url);
    }
    case 'ready': {
      const pr = await view(branch);
      if (!pr) throw new Error(`no PR for ${branch}`);
      if (pr.isDraft) await gh(['pr', 'ready', branch]);
      return console.log(pr.url);
    }
    case 'merge': {
      const pr = await view(branch);
      if (!pr) throw new Error(`no PR for ${branch}`);
      if (pr.isDraft) await gh(['pr', 'ready', branch]);
      const sha = await waitForCi(branch);
      await gh(['pr', 'merge', branch, '--merge', '--match-head-commit', sha]);
      const repo = await gh(['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'], { idempotent: true });
      await gh(['api', '-X', 'DELETE', `repos/${repo}/git/refs/heads/${branch}`]).catch(() => null);
      return console.log(`merged ${pr.url}`);
    }
    default:
      throw new Error('usage: node factory/pr.mjs open|url|ready|merge <factory/NNN-slug> [...]');
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).catch((err) => {
    console.error(err.stderr?.trim() || err.message);
    process.exit(1);
  });
}
