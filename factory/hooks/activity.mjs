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
// queries and tool output are never logged.
//
// On SubagentStop from a factory agent (not the main session), after the stop
// line it reads the subagent transcript (agent_transcript_path: absolute, .jsonl,
// regular file, at most 50 MiB) only to count tokens, and appends one `cost` line
// per model: ts, event, agent_type, agent_id, model, usd and token totals (input,
// cacheWrite5m, cacheWrite1h, cacheRead, output), priced from the "prices" in
// <CLAUDE_PROJECT_DIR>/factory/config.json (USD per million tokens). The
// transcript's text and its path are never logged.
//
// The log rotates to activity.jsonl.1 at 1 MiB. The hook never writes to stdout
// or stderr, never creates factory/, never reads the log and always exits 0.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const MAX_BYTES = 1048576;
export const MAX_FIELD_CHARS = 120;
export const MAX_TRANSCRIPT_BYTES = 52428800;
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
// Model ids are logged verbatim, so only short ids from this alphabet are accepted.
const SAFE_MODEL = /^[A-Za-z0-9._:@-]{1,120}$/;
// Token totals and prices share these names, in this order.
const PRICE_FIELDS = ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output'];
const TOKENS_PER_PRICE_UNIT = 1e6;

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

const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** A finite, non-negative token count as an integer; anything else is 0. */
const tokenCount = (v) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);

/**
 * Cache writes of one usage object as { cacheWrite5m, cacheWrite1h }. With a
 * cache_creation object only its two ephemeral fields count; without one, the
 * whole cache_creation_input_tokens is a 5-minute write (the API default).
 */
function splitCacheCreation(usage) {
  if (isPlainObject(usage.cache_creation)) {
    return {
      cacheWrite5m: tokenCount(usage.cache_creation.ephemeral_5m_input_tokens),
      cacheWrite1h: tokenCount(usage.cache_creation.ephemeral_1h_input_tokens),
    };
  }
  return { cacheWrite5m: tokenCount(usage.cache_creation_input_tokens), cacheWrite1h: 0 };
}

/** Tokens of one usage object, keyed and ordered as PRICE_FIELDS. */
function usageTokens(usage) {
  const { cacheWrite5m, cacheWrite1h } = splitCacheCreation(usage);
  return {
    input: tokenCount(usage.input_tokens),
    cacheWrite5m,
    cacheWrite1h,
    cacheRead: tokenCount(usage.cache_read_input_tokens),
    output: tokenCount(usage.output_tokens),
  };
}

/** One transcript line as { model, id, tokens }, or null when it is not a usable assistant line. */
function parseAssistantLine(text) {
  if (text.trim() === '') return null;
  let row;
  try {
    row = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isPlainObject(row) || row.type !== 'assistant' || !isPlainObject(row.message)) return null;
  const { model, id, usage } = row.message;
  if (typeof model !== 'string' || !SAFE_MODEL.test(model) || !isPlainObject(usage)) return null;
  return { model, id: typeof id === 'string' ? id : null, tokens: usageTokens(usage) };
}

const isPrice = (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0;

/** The valid price entry for a model (exact key or "key-" prefix, longest key wins), else null. */
function priceFor(model, prices) {
  if (!isPlainObject(prices)) return null;
  let best = null;
  for (const key of Object.keys(prices)) {
    const matches = model === key || model.startsWith(`${key}-`);
    if (matches && (best === null || key.length > best.length)) best = key;
  }
  const entry = best === null ? null : prices[best];
  return isPlainObject(entry) && PRICE_FIELDS.every((k) => isPrice(entry[k])) ? entry : null;
}

function usdFor(tokens, price) {
  if (price === null) return null;
  const usd = PRICE_FIELDS.reduce((sum, k) => sum + tokens[k] * price[k], 0) / TOKENS_PER_PRICE_UNIT;
  return Math.round(usd * 1e4) / 1e4;
}

const addTokens = (a, b) => Object.fromEntries(PRICE_FIELDS.map((k) => [k, a[k] + b[k]]));

const hasTokens = (t) => PRICE_FIELDS.some((k) => t[k] > 0);

/**
 * Price a subagent transcript per model. Pure: no I/O.
 * Assistant lines are deduped by message.id (the first line wins); lines without a
 * string id each count. Unsafe model ids and all-zero models give no line.
 * @param {unknown} transcriptText  JSONL transcript text
 * Cache writes are split into 5-minute and 1-hour totals; usd is null unless all
 * five prices of the matched entry are finite and non-negative.
 * @param {unknown} prices  { [modelKey]: { input, cacheWrite5m, cacheWrite1h, cacheRead, output } }
 *   in USD per 1M tokens
 * @param {{agent_type: string, agent_id?: unknown, now?: Date}} meta
 * @returns {Array<{ts: string, event: 'cost', agent_type: string, agent_id: string|null, model: string,
 *   usd: number|null, tokens: {input: number, cacheWrite5m: number, cacheWrite1h: number,
 *   cacheRead: number, output: number}}>}
 */
export function costLines(transcriptText, prices, meta) {
  if (typeof transcriptText !== 'string') return [];
  const { agent_type: agentType, agent_id: agentId, now = new Date() } = meta ?? {};
  const seenIds = new Set();
  const totals = new Map(); // model -> tokens, in first-seen order
  for (const text of transcriptText.split('\n')) {
    const parsed = parseAssistantLine(text);
    if (!parsed) continue;
    if (parsed.id !== null) {
      if (seenIds.has(parsed.id)) continue;
      seenIds.add(parsed.id);
    }
    const prev = totals.get(parsed.model);
    totals.set(parsed.model, prev ? addTokens(prev, parsed.tokens) : parsed.tokens);
  }
  const ts = now.toISOString();
  return [...totals]
    .filter(([, tokens]) => hasTokens(tokens))
    .map(([model, tokens]) => ({
      ts,
      event: 'cost',
      agent_type: agentType,
      agent_id: clean(agentId),
      model,
      usd: usdFor(tokens, priceFor(model, prices)),
      tokens,
    }));
}

/**
 * Read a subagent transcript once. Accepts only an absolute .jsonl path to a
 * regular file (lstat, so symlinks are refused) of at most MAX_TRANSCRIPT_BYTES.
 * @returns {string|null} null when the path is unsafe or unreadable
 */
export function readTranscript(rawPath, fsApi = fs) {
  if (typeof rawPath !== 'string' || rawPath === '') return null;
  const file = toNative(rawPath);
  if (!path.isAbsolute(file) || !file.endsWith('.jsonl')) return null;
  try {
    const st = fsApi.lstatSync(file);
    if (!st.isFile() || st.size > MAX_TRANSCRIPT_BYTES) return null;
    return fsApi.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

/** The object "prices" of <root>/factory/config.json, or {} on any failure. */
export function loadPrices(root, fsApi = fs) {
  try {
    const file = path.join(toNative(root), 'factory', 'config.json');
    const config = JSON.parse(fsApi.readFileSync(file, 'utf8'));
    return isPlainObject(config) && isPlainObject(config.prices) ? config.prices : {};
  } catch {
    return {};
  }
}

/** Append one cost line per model for a factory SubagentStop. Never throws. */
function logCosts(input, root, stopLine, now) {
  try {
    const text = readTranscript(input.agent_transcript_path);
    if (text === null) return;
    const meta = { agent_type: stopLine.agent_type, agent_id: input.agent_id, now };
    for (const line of costLines(text, loadPrices(root), meta)) appendLine(root, line);
  } catch {
    // Pricing is best effort: the stop line is already written.
  }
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
    const now = new Date();
    const line = toLine(input, root, now);
    if (!line) return;
    // The stop line goes first so a pricing failure can never lose it.
    appendLine(root, line);
    if (line.event === 'SubagentStop' && line.agent_type !== 'main') logCosts(input, root, line, now);
  } catch {
    // Logging must never interfere with Claude: swallow everything.
  }
}

if (process.argv[1] && norm(process.argv[1]) === norm(fileURLToPath(import.meta.url))) {
  main().finally(() => process.exit(0));
}
