#!/usr/bin/env node
// Optional, async Claude Code command hook that logs factory agent activity.
// Not wired in .claude/settings.json: a human opts in through
// .claude/settings.local.json (see README "Activity hook (optional)").
//
// Claude Code passes the event as JSON on stdin. For PreToolUse, PostToolUse,
// PostToolUseFailure, SubagentStart and SubagentStop from the main session or a
// factory agent, it appends one redacted JSON line to
//   <CLAUDE_PROJECT_DIR>/factory/activity.jsonl
// with exactly: ts, agent_type, agent_id, event, tool, target, ok.
//
// `target` is short and privacy-safe: a repo-relative path for file tools and
// Glob/Grep, the first word of a Bash command, or a WebFetch hostname. Contents,
// edit strings, full commands, URL paths and queries, patterns, prompts, search
// queries, tool output and transcripts are never logged.
//
// The log rotates to activity.jsonl.1 at 1 MiB. The hook never writes to stdout
// or stderr, never creates factory/, never reads the log and always exits 0.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 1048576;
export const MAX_FIELD_CHARS = 120;
export const FACTORY_AGENTS = Object.freeze([
  'intake',
  'researcher',
  'planner',
  'spec-writer',
  'builder',
  'reviewer-security',
  'reviewer-ux',
  'reviewer-ui',
  'reviewer-code',
  'approver',
]);

const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse', 'PostToolUseFailure']);
const SUBAGENT_EVENTS = new Set(['SubagentStart', 'SubagentStop']);
const OK_BY_EVENT = { PostToolUse: true, PostToolUseFailure: false };
const FILE_TOOLS = { Read: 'file_path', Edit: 'file_path', Write: 'file_path', MultiEdit: 'file_path', NotebookEdit: 'notebook_path' };
const DIR_TOOLS = new Set(['Glob', 'Grep']);
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

const isWindows = process.platform === 'win32';
// Git Bash / MSYS style "/c/Users/..." -> "c:/Users/..." on Windows.
const toNative = (p) => (isWindows ? p.replace(/^\/([a-zA-Z])(?=\/)/, '$1:') : p);
const norm = (p) => {
  const s = path.resolve(toNative(p)).replace(/\\/g, '/');
  return isWindows ? s.toLowerCase() : s;
};

/** Strip control characters and cap the length; empty or non-string gives null. */
function clean(value) {
  if (typeof value !== 'string') return null;
  const s = value.replace(CONTROL_CHARS, '').slice(0, MAX_FIELD_CHARS);
  return s === '' ? null : s;
}

/** Map a raw agent_type to a logged name, or null when it is not a factory agent. */
function agentName(agentType) {
  if (agentType === undefined || agentType === null || agentType === '') return 'main';
  return FACTORY_AGENTS.includes(agentType) ? agentType : null;
}

/**
 * Repo-relative path with forward slashes, resolved against root.
 * @returns {string|null} "." for the root itself, null when outside or missing
 */
function relativeToRoot(raw, root) {
  if (typeof raw !== 'string' || raw === '') return null;
  const rootAbs = path.resolve(toNative(root));
  const target = path.resolve(rootAbs, toNative(raw));
  const rootN = norm(rootAbs);
  const targetN = norm(target);
  if (targetN === rootN) return '.';
  if (!targetN.startsWith(rootN + '/')) return null;
  return target.slice(rootAbs.length + 1).replace(/\\/g, '/');
}

function bashTarget(command) {
  if (typeof command !== 'string') return null;
  const first = command.trim().split(/\s+/)[0];
  return first && !first.includes('=') ? first : null;
}

function hostTarget(url) {
  if (typeof url !== 'string') return null;
  try {
    return new URL(url).hostname || null;
  } catch {
    return null;
  }
}

/** Short, redacted target for a tool call. */
function targetFor(toolName, toolInput, root) {
  const ti = toolInput && typeof toolInput === 'object' ? toolInput : {};
  if (Object.hasOwn(FILE_TOOLS, toolName)) {
    const rel = relativeToRoot(ti[FILE_TOOLS[toolName]], root);
    return rel === '.' ? null : rel;
  }
  if (DIR_TOOLS.has(toolName)) return relativeToRoot(ti.path, root);
  if (toolName === 'Bash') return bashTarget(ti.command);
  if (toolName === 'WebFetch') return hostTarget(ti.url);
  return null;
}

/**
 * Turn a hook input into one redacted log line.
 * @param {unknown} input  hook stdin JSON
 * @param {string} root    project root (CLAUDE_PROJECT_DIR)
 * @param {Date} [now]
 * @returns {{ts: string, agent_type: string, agent_id: string|null, event: string,
 *   tool: string|null, target: string|null, ok: boolean|null} | null}
 *   null when the event or agent is not logged
 */
export function toLine(input, root, now = new Date()) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
  const event = input.hook_event_name;
  const isToolEvent = TOOL_EVENTS.has(event);
  if (!isToolEvent && !SUBAGENT_EVENTS.has(event)) return null;
  const agentType = agentName(input.agent_type);
  if (agentType === null) return null;

  const tool = isToolEvent ? clean(input.tool_name) : null;
  const target = isToolEvent ? clean(targetFor(input.tool_name, input.tool_input, root)) : null;
  return {
    ts: now.toISOString(),
    agent_type: agentType,
    agent_id: clean(input.agent_id),
    event,
    tool,
    target,
    ok: OK_BY_EVENT[event] ?? null,
  };
}

/**
 * Append a line to <root>/factory/activity.jsonl, rotating to .1 when the result
 * would exceed MAX_BYTES. Never creates factory/ and never reads the log.
 * @throws when factory/ is missing or the log is not a regular file
 */
export function appendLine(root, line, fsApi = fs) {
  const file = path.join(toNative(root), 'factory', 'activity.jsonl');
  const data = JSON.stringify(line) + '\n';
  let size = 0;
  try {
    // lstat so a symlinked log is refused rather than followed.
    const st = fsApi.lstatSync(file);
    if (!st.isFile()) throw new Error(`${file} is not a regular file`);
    size = st.size;
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  if (size > 0 && size + Buffer.byteLength(data) > MAX_BYTES) {
    fsApi.renameSync(file, `${file}.1`);
  }
  fsApi.appendFileSync(file, data);
}

async function main() {
  try {
    let raw = '';
    for await (const chunk of process.stdin) raw += chunk;
    const root = process.env.CLAUDE_PROJECT_DIR || '';
    if (!root) return;
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return;
    }
    const line = toLine(input, root, new Date());
    if (line) appendLine(root, line);
  } catch {
    // Logging must never interfere with Claude: swallow everything.
  }
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  main().finally(() => process.exit(0));
}
