#!/usr/bin/env node
// PreToolUse hook: confine the `researcher` subagent's file writes to its own
// research.md. Wired in .claude/settings.json for Write|Edit|MultiEdit|NotebookEdit.
//
// Claude Code passes the tool call as JSON on stdin. Inside a subagent the input
// carries `agent_type` (the agent's name). Calls from any other agent, or from the
// main session, are left alone (exit 0). For the researcher, the target must be one of:
//   <root>/factory/jobs/<NNN-slug>/research.md
//   <root>/factory/epics/<n>/research.md
//   <root>/factory/proposals/<slug>-research.md
// and its parent folder must already exist (the orchestrator or /grill creates it),
// with no symlinks along the way. Anything else exits 2, which blocks the call even
// when a permission allow rule matches. The researcher fails closed: unreadable input
// or a missing path is blocked too.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARDED_AGENT = 'researcher';

/** Allowed paths, relative to the project root, with forward slashes. */
const ALLOWED = [
  /^factory\/jobs\/\d{3}-[a-z0-9]+(?:-[a-z0-9]+)*\/research\.md$/,
  /^factory\/epics\/[1-9]\d{0,8}\/research\.md$/,
  /^factory\/proposals\/[a-z0-9]+(?:-[a-z0-9]+)*-research\.md$/,
];

const isWindows = process.platform === 'win32';
// Git Bash / MSYS style "/c/Users/..." -> "c:/Users/..." on Windows.
const toNative = (p) => (isWindows ? p.replace(/^\/([a-zA-Z])(?=\/)/, '$1:') : p);
const norm = (p) => {
  const s = path.resolve(toNative(p)).replace(/\\/g, '/');
  return isWindows ? s.toLowerCase() : s;
};

/**
 * Decide whether a tool call is allowed.
 * @param {object} input  hook stdin JSON
 * @param {string} root   project root (CLAUDE_PROJECT_DIR)
 * @param {object} [fsApi] injectable for tests: { lstatSync, realpathSync }
 * @returns {{ allow: boolean, reason?: string }}
 */
export function decide(input, root, fsApi = fs) {
  if (!input || typeof input !== 'object') {
    return { allow: false, reason: 'unreadable hook input' };
  }
  if (input.agent_type !== GUARDED_AGENT) return { allow: true };

  const ti = input.tool_input ?? {};
  const rawTarget = ti.file_path ?? ti.notebook_path;
  if (typeof rawTarget !== 'string' || rawTarget === '') {
    return { allow: false, reason: 'no file path in tool input' };
  }
  if (!root) return { allow: false, reason: 'project root unknown (CLAUDE_PROJECT_DIR unset)' };
  const target = path.resolve(toNative(rawTarget));

  const rootN = norm(root);
  const targetN = norm(target);
  if (!targetN.startsWith(rootN + '/')) {
    return { allow: false, reason: `${target} is outside the project` };
  }
  const rel = targetN.slice(rootN.length + 1);
  if (!ALLOWED.some((re) => re.test(rel))) {
    return { allow: false, reason: `${target} is not an allowed research.md path` };
  }

  // Parent folder must already exist and be a real directory (no symlink),
  // and every folder from the root down must resolve to itself.
  const parent = path.dirname(path.resolve(target));
  let st;
  try {
    st = fsApi.lstatSync(parent);
  } catch {
    return { allow: false, reason: `folder ${parent} does not exist; the orchestrator creates it first` };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { allow: false, reason: `${parent} is not a plain directory` };
  }
  try {
    if (norm(fsApi.realpathSync(parent)) !== norm(parent)) {
      return { allow: false, reason: `${parent} resolves through a symlink` };
    }
  } catch {
    return { allow: false, reason: `cannot resolve ${parent}` };
  }

  // The file itself, if present, must not be a symlink.
  try {
    if (fsApi.lstatSync(target).isSymbolicLink()) {
      return { allow: false, reason: `${target} is a symlink` };
    }
  } catch {
    // does not exist yet: fine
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
  const root = process.env.CLAUDE_PROJECT_DIR || '';
  const { allow, reason } = decide(input, root);
  if (allow) process.exit(0);
  process.stderr.write(
    `researcher-guard: blocked. The researcher may write only its own research.md ` +
      `(factory/jobs/<job>/, factory/epics/<n>/ or factory/proposals/<slug>-research.md). ${reason}.\n`,
  );
  process.exit(2);
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) main();
