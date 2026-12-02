#!/usr/bin/env node
// PreToolUse hook that confines the `researcher` subagent. Wired in
// .claude/settings.json for Write|Edit|MultiEdit|NotebookEdit|WebFetch.
//
// Claude Code passes the tool call as JSON on stdin. Inside a subagent the input
// carries `agent_type` (the agent's name). Calls from any other agent, or from the
// main session, are left alone (exit 0). For the researcher:
//
// * File writes must target one of
//     <root>/factory/jobs/<NNN-slug>/research.md
//     <root>/factory/epics/<n>/research.md
//     <root>/factory/proposals/<slug>-research.md
//   in a folder that already exists (the orchestrator or /grill creates it), with
//   no symlinks along the way.
// * WebFetch URLs must be http(s), on the default port, with no credentials, and
//   their host must exactly equal a domain from a `WebFetch(domain:<host>)` allow
//   rule in <root>/.claude/settings.json. That file is the single list: add a
//   domain there and both the permission and this guard accept it.
//
// Anything else exits 2, which blocks the call even when a permission allow rule
// matches or auto mode would approve it. The researcher fails closed: unreadable
// input, a missing path or URL, or an unreadable settings file is blocked too.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const GUARDED_AGENT = 'researcher';
const WRITE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);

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
 * Read the WebFetch domain allowlist from the project's settings.json.
 * @returns {string[]} lower-cased hosts
 * @throws if the file is missing or not valid JSON
 */
export function loadFetchDomains(root, fsApi = fs) {
  const file = path.join(toNative(root), '.claude', 'settings.json');
  const settings = JSON.parse(fsApi.readFileSync(file, 'utf8'));
  const allow = settings?.permissions?.allow;
  if (!Array.isArray(allow)) return [];
  const out = [];
  for (const rule of allow) {
    const m = typeof rule === 'string' && /^WebFetch\(domain:([a-z0-9.-]+)\)$/i.exec(rule.trim());
    if (m) out.push(m[1].toLowerCase());
  }
  return out;
}

/**
 * Decide whether a researcher WebFetch call is allowed.
 * @returns {{ allow: boolean, reason?: string }}
 */
export function decideFetch(input, root, fsApi = fs) {
  const raw = input.tool_input?.url;
  if (typeof raw !== 'string' || raw === '') return { allow: false, reason: 'no url in tool input' };
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { allow: false, reason: `${raw} is not a valid URL` };
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { allow: false, reason: `${url.protocol} URLs are not allowed` };
  }
  if (url.username || url.password) return { allow: false, reason: 'URLs with credentials are not allowed' };
  if (url.port !== '') return { allow: false, reason: `non-default port ${url.port} is not allowed` };
  if (!root) return { allow: false, reason: 'project root unknown (CLAUDE_PROJECT_DIR unset)' };

  let domains;
  try {
    domains = loadFetchDomains(root, fsApi);
  } catch {
    return { allow: false, reason: 'cannot read the domain allowlist in .claude/settings.json' };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!domains.includes(host)) {
    return {
      allow: false,
      reason: `${host} is not on the allowlist (${domains.join(', ') || 'empty'}); a human adds WebFetch(domain:${host}) to .claude/settings.json`,
    };
  }
  return { allow: true };
}

/**
 * Decide whether a researcher file write is allowed.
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
  if (!targetN.startsWith(rootN + '/')) {
    return { allow: false, reason: `${target} is outside the project` };
  }
  const rel = targetN.slice(rootN.length + 1);
  if (!ALLOWED.some((re) => re.test(rel))) {
    return { allow: false, reason: `${target} is not an allowed research.md path` };
  }

  // Parent folder must already exist, be a real directory and resolve to itself.
  const parent = path.dirname(target);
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

/**
 * Decide whether a tool call is allowed.
 * @param {object} input  hook stdin JSON
 * @param {string} root   project root (CLAUDE_PROJECT_DIR)
 * @param {object} [fsApi] injectable for tests
 * @returns {{ allow: boolean, reason?: string, kind?: 'write' | 'fetch' }}
 */
export function decide(input, root, fsApi = fs) {
  if (!input || typeof input !== 'object') {
    return { allow: false, reason: 'unreadable hook input' };
  }
  if (input.agent_type !== GUARDED_AGENT) return { allow: true };
  if (input.tool_name === 'WebFetch') return { ...decideFetch(input, root, fsApi), kind: 'fetch' };
  if (WRITE_TOOLS.has(input.tool_name) || input.tool_input?.file_path || input.tool_input?.notebook_path) {
    return { ...decideWrite(input, root, fsApi), kind: 'write' };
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
  const { allow, reason, kind } = decide(input, root);
  if (allow) process.exit(0);
  const rule =
    kind === 'fetch'
      ? 'The researcher may fetch only domains allowlisted in .claude/settings.json.'
      : 'The researcher may write only its own research.md ' +
        '(factory/jobs/<job>/, factory/epics/<n>/ or factory/proposals/<slug>-research.md).';
  process.stderr.write(`researcher-guard: blocked. ${rule} ${reason}.\n`);
  process.exit(2);
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) main();
