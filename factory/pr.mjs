#!/usr/bin/env node
// Pull-request helper for factory job branches (GitHub is the code host).
// Only factory/NNN-slug branches are accepted, and merge waits for CI.
//   node factory/pr.mjs open  <branch> <issueNumber> <title> <bodyFile>   draft PR "Closes #n"; prints URL
//   node factory/pr.mjs url   <branch>                                     prints PR URL (or nothing)
//   node factory/pr.mjs ready <branch>                                     mark ready for review
//   node factory/pr.mjs merge <branch>                                     wait for CI green, merge, delete remote branch
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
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

async function view(branch) {
  try {
    return JSON.parse(await gh(['pr', 'view', branch, '--json', 'url,isDraft,state,number'], { idempotent: true }));
  } catch {
    return null;
  }
}

async function waitForChecks(branch, { attempts = 12, delayMs = 10_000 } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      await gh(['pr', 'checks', branch, '--watch', '--fail-fast', '--interval', '10'], { idempotent: true });
      return;
    } catch (err) {
      const msg = `${err.stdout ?? ''}${err.stderr ?? ''}`;
      if (!/no checks reported/i.test(msg)) throw new Error(`CI failed for ${branch}:\n${msg.trim()}`);
      await sleep(delayMs); // checks not registered yet
    }
  }
  throw new Error(`no CI checks appeared for ${branch}`);
}

async function main([command, branch, ...args]) {
  assertBranch(branch);
  switch (command) {
    case 'open': {
      const existing = await view(branch);
      if (existing && existing.state === 'OPEN') return console.log(existing.url);
      const [issueNumber, title, bodyFile] = args;
      if (!/^\d+$/.test(issueNumber ?? '') || !title || !bodyFile) throw new Error('usage: open <branch> <issueNumber> <title> <bodyFile>');
      const body = prBody(issueNumber, await readFile(bodyFile, 'utf8'));
      return console.log(await gh(['pr', 'create', '--draft', '--base', 'main', '--head', branch, '--title', title, '--body', body]));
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
      await waitForChecks(branch);
      await gh(['pr', 'merge', branch, '--merge']);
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
