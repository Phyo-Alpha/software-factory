#!/usr/bin/env node
// PreToolUse hook that confines the `builder` subagent's file writes. Wired in
// .claude/settings.json for Write|Edit|MultiEdit|NotebookEdit, next to
// researcher-guard.mjs.
//
// Claude Code passes the tool call as JSON on stdin. Inside a subagent the input
// carries `agent_type`. Calls from any other agent, or from the main session, are
// left alone (exit 0). For the builder, a write must target either
//   <root>/.worktrees/<NNN-slug>/<path>          (not the worktree's .git)
//   <root>/factory/jobs/<NNN-slug>/build.md
// The worktree or job folder must already exist, and no symlink may lead out of
// it. Everything else exits 2: other job files (issue.md, intake.md, spec.md,
// decision.md, round-*/), factory/epics/**, factory/board.json and the main
// checkout. The builder fails closed: unreadable input, a missing path or an
// unknown project root is blocked too.
//
// Bash is not covered (as for the researcher); the builder's Bash rules stay prose.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARDED_AGENT = 'builder';
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
const JOB_ID = '\\d{3}-[a-z0-9]+(?:-[a-z0-9]+)*';
const IN_WORKTREE = new RegExp(`^\\.worktrees/(${JOB_ID})/(.+)$`);
const BUILD_MD = new RegExp(`^factory/jobs/(${JOB_ID})/build\\.md$`);

const isWindows = process.platform === 'win32';
// Git Bash / MSYS style "/c/Users/..." -> "c:/Users/..." on Windows.
const toNative = (p) => (isWindows ? p.replace(/^\/([a-zA-Z])(?=\/)/, '$1:') : p);
const norm = (p) => {
  const s = path.resolve(toNative(p)).replace(/\\/g, '/');
  return isWindows ? s.toLowerCase() : s;
};
const within = (child, parent) => child === parent || child.startsWith(parent + '/');

/** The nearest ancestor of `p` (or `p` itself) that exists on disk. */
function nearestExisting(p, fsApi) {
  let current = p;
  for (;;) {
    try {
      fsApi.lstatSync(current);
      return current;
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return null;
      current = parent;
    }
  }
}

/**
 * The target must stay inside `base` after resolving symlinks, and must not
 * itself be a symlink.
 * @returns {string | null} the block reason, or null when the target is fine
 */
function symlinkEscape(target, base, fsApi) {
  let st;
  try {
    st = fsApi.lstatSync(base);
  } catch {
    return `${base} does not exist; the orchestrator creates it first`;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return `${base} is not a plain directory`;
  const existing = nearestExisting(target, fsApi);
  if (existing === null) return `cannot resolve ${target}`;
  try {
    if (!within(norm(fsApi.realpathSync(existing)), norm(fsApi.realpathSync(base)))) {
      return `${target} resolves through a symlink outside ${base}`;
    }
  } catch {
    return `cannot resolve ${target}`;
  }
  if (existing === target) {
    try {
      if (fsApi.lstatSync(target).isSymbolicLink()) return `${target} is a symlink`;
    } catch {
      return `cannot read ${target}`;
    }
  }
  return null;
}

/**
 * Decide whether a builder file write is allowed.
 * @returns {{ allow: boolean, reason?: string }}
 */
export function decideWrite(input, root, fsApi = fs) {
  const ti = input.tool_input ?? {};
  const rawTarget = ti.file_path ?? ti.notebook_path;
  if (typeof rawTarget !== 'string' || rawTarget === '') {
    return { allow: false, reason: 'no file path in tool input' };
  }
  if (!root) return { allow: false, reason: 'project root unknown (CLAUDE_PROJECT_DIR unset)' };
  const target = path.resolve(toNative(rawTarget));
  const rootN = norm(root);
  const targetN = norm(target);
  if (!targetN.startsWith(rootN + '/')) return { allow: false, reason: `${target} is outside the project` };
  const rel = targetN.slice(rootN.length + 1);

  const wt = IN_WORKTREE.exec(rel);
  if (wt) {
    const inner = wt[2];
    if (inner === '.git' || inner.startsWith('.git/')) {
      return { allow: false, reason: `${target} is the worktree's git metadata` };
    }
    const reason = symlinkEscape(target, path.join(toNative(root), '.worktrees', wt[1]), fsApi);
    return reason ? { allow: false, reason } : { allow: true };
  }
  const job = BUILD_MD.exec(rel);
  if (job) {
    const reason = symlinkEscape(target, path.join(toNative(root), 'factory', 'jobs', job[1]), fsApi);
    return reason ? { allow: false, reason } : { allow: true };
  }
  return { allow: false, reason: `${target} is outside the job's worktree and build.md` };
}

/**
 * Decide whether a tool call is allowed.
 * @param {object} input  hook stdin JSON
 * @param {string} root   project root (CLAUDE_PROJECT_DIR)
 * @param {object} [fsApi] injectable for tests
 * @returns {{ allow: boolean, reason?: string }}
 */
export function decide(input, root, fsApi = fs) {
  if (!input || typeof input !== 'object') return { allow: false, reason: 'unreadable hook input' };
  if (input.agent_type !== GUARDED_AGENT) return { allow: true };
  if (WRITE_TOOLS.has(input.tool_name) || input.tool_input?.file_path || input.tool_input?.notebook_path) {
    return decideWrite(input, root, fsApi);
  }
  return { allow: true };
}

async function main() {
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  let input = null;
  try {
    input = JSON.parse(raw);
  } catch {
    input = null;
  }
  const { allow, reason } = decide(input, process.env.CLAUDE_PROJECT_DIR || '');
  if (allow) process.exit(0);
  process.stderr.write(
    `builder-guard: blocked. The builder may write only inside .worktrees/<job>/ and factory/jobs/<job>/build.md. ${reason}.\n`,
  );
  process.exit(2);
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) main();
