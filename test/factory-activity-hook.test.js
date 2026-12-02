import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { toLine, appendLine, FACTORY_AGENTS, MAX_BYTES } from '../factory/hooks/activity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');
const SCRIPT = path.join(REPO, 'factory', 'hooks', 'activity.mjs');
const NOW = new Date('2026-01-02T03:04:05.000Z');
const KEYS = ['ts', 'agent_type', 'agent_id', 'event', 'tool', 'target', 'ok'];

let root;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  fs.mkdirSync(path.join(root, 'factory'));
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

/** Fresh temp root with a factory/ folder; caller removes it. */
function freshRoot({ withFactory = true } = {}) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-'));
  if (withFactory) fs.mkdirSync(path.join(r, 'factory'));
  return r;
}

const logOf = (r) => path.join(r, 'factory', 'activity.jsonl');

function run(input, { raw, env, cwd } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: raw ?? JSON.stringify(input),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
    cwd,
    encoding: 'utf8',
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const tool = (toolName, toolInput, extra = {}) => ({
  hook_event_name: 'PreToolUse',
  agent_type: 'builder',
  agent_id: 'agent-1',
  tool_name: toolName,
  tool_input: toolInput,
  ...extra,
});

const targetOf = (toolName, toolInput) => toLine(tool(toolName, toolInput), root, NOW).target;

// Shared fixture: every tool, stuffed with sentinel secrets that must never be logged.
const SECRET_INPUTS = () => [
  tool('Write', { file_path: path.join(root, 'src', 'a.js'), content: 'sk-SECRET-content' }),
  tool('Edit', { file_path: path.join(root, 'src', 'a.js'), old_string: 'sk-SECRET-old', new_string: 'sk-SECRET-new' }),
  tool('MultiEdit', { file_path: 'src/a.js', edits: [{ old_string: 'sk-SECRET-old2', new_string: 'sk-SECRET-new2' }] }),
  tool('NotebookEdit', { notebook_path: 'nb.ipynb', new_source: 'sk-SECRET-cell' }),
  tool('Read', { file_path: path.join(root, 'README.md') }),
  tool('Bash', { command: 'curl -H "Authorization: Bearer sk-SECRET-bash" https://x', description: 'sk-SECRET-desc' }),
  tool('Bash', { command: 'TOKEN=sk-SECRET-env gh pr list' }),
  tool('WebFetch', { url: 'https://user:sk-SECRET-pw@api.example.com/p/sk-SECRET-path?q=sk-SECRET-query', prompt: 'sk-SECRET-prompt' }),
  tool('WebSearch', { query: 'sk-SECRET-search' }),
  tool('Grep', { pattern: 'sk-SECRET-grep', path: 'src' }),
  tool('Glob', { pattern: '**/sk-SECRET-glob*', path: root }),
  tool('Task', { prompt: 'sk-SECRET-task', description: 'sk-SECRET-taskdesc' }),
  { ...tool('Write', { file_path: 'src/b.js', content: 'sk-SECRET-post' }), hook_event_name: 'PostToolUse', tool_response: { output: 'sk-SECRET-resp' } },
  { ...tool('Bash', { command: 'ls' }), hook_event_name: 'PostToolUseFailure', error: 'sk-SECRET-err' },
  { hook_event_name: 'SubagentStart', agent_type: 'reviewer-security', agent_id: 'a2', prompt: 'sk-SECRET-sub' },
  { hook_event_name: 'SubagentStop', agent_type: 'reviewer-security', agent_id: 'a2', last_assistant_message: 'sk-SECRET-last', agent_transcript_path: '/tmp/sk-SECRET-tr' },
];

// ---------- AC1 line shape ----------

test('AC1 returns the exact keys in order with ts, event and agent_id', () => {
  const line = toLine(tool('Read', { file_path: 'x.js' }), root, NOW);
  assert.deepEqual(Object.keys(line), KEYS);
  assert.equal(line.ts, '2026-01-02T03:04:05.000Z');
  assert.equal(line.event, 'PreToolUse');
  assert.equal(line.agent_id, 'agent-1');
  assert.equal(line.tool, 'Read');
  assert.equal(line.ok, null);
});

test('AC1 ok is true for PostToolUse, false for PostToolUseFailure', () => {
  const post = toLine({ ...tool('Read', {}), hook_event_name: 'PostToolUse' }, root, NOW);
  const fail = toLine({ ...tool('Read', {}), hook_event_name: 'PostToolUseFailure' }, root, NOW);
  assert.equal(post.ok, true);
  assert.equal(post.event, 'PostToolUse');
  assert.equal(fail.ok, false);
  assert.equal(fail.event, 'PostToolUseFailure');
});

test('AC1 Subagent events have tool, target and ok null', () => {
  for (const event of ['SubagentStart', 'SubagentStop']) {
    const line = toLine({ hook_event_name: event, agent_type: 'planner', agent_id: 'p1', tool_name: 'Read' }, root, NOW);
    assert.deepEqual(Object.keys(line), KEYS);
    assert.equal(line.event, event);
    assert.equal(line.agent_type, 'planner');
    assert.equal(line.tool, null);
    assert.equal(line.target, null);
    assert.equal(line.ok, null);
  }
});

test('AC1 non-string agent_id becomes null', () => {
  assert.equal(toLine(tool('Read', {}, { agent_id: undefined }), root, NOW).agent_id, null);
  assert.equal(toLine(tool('Read', {}, { agent_id: 42 }), root, NOW).agent_id, null);
});

test('AC1 other events and non-object input return null', () => {
  for (const event of ['UserPromptSubmit', 'Stop', 'Notification', undefined, '']) {
    assert.equal(toLine({ ...tool('Read', {}), hook_event_name: event }, root, NOW), null);
  }
  for (const input of [null, undefined, 'x', 3, true, []]) {
    assert.equal(toLine(input, root, NOW), null);
  }
});

test('AC1 now defaults to the current time', () => {
  const line = toLine(tool('Read', {}), root);
  assert.ok(Math.abs(Date.parse(line.ts) - Date.now()) < 5000);
});

// ---------- AC2 agent filter ----------

test('AC2 missing, null or empty agent_type is "main"', () => {
  const base = { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input: {} };
  assert.equal(toLine(base, root, NOW).agent_type, 'main');
  assert.equal(toLine({ ...base, agent_type: null }, root, NOW).agent_type, 'main');
  assert.equal(toLine({ ...base, agent_type: '' }, root, NOW).agent_type, 'main');
});

test('AC2 factory agents are kept as is', () => {
  const expected = ['intake', 'researcher', 'planner', 'spec-writer', 'builder', 'reviewer-security',
    'reviewer-ux', 'reviewer-ui', 'reviewer-code', 'approver'];
  assert.deepEqual([...FACTORY_AGENTS].sort(), [...expected].sort());
  for (const agent of expected) {
    assert.equal(toLine(tool('Read', {}, { agent_type: agent }), root, NOW).agent_type, agent);
  }
});

test('AC2 other agent types return null and the CLI writes nothing', () => {
  assert.equal(toLine(tool('Read', {}, { agent_type: 'general-purpose' }), root, NOW), null);
  assert.equal(toLine(tool('Read', {}, { agent_type: 7 }), root, NOW), null);
  const r = freshRoot();
  try {
    const res = run(tool('Read', {}, { agent_type: 'general-purpose' }), { env: { CLAUDE_PROJECT_DIR: r } });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');
    assert.equal(fs.existsSync(logOf(r)), false);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

// ---------- AC3 target and redaction ----------

test('AC3 file tools give the repo-relative path with forward slashes', () => {
  const abs = path.join(root, 'src', 'a b.js');
  for (const t of ['Read', 'Edit', 'Write', 'MultiEdit']) {
    assert.equal(targetOf(t, { file_path: abs }), 'src/a b.js');
  }
  assert.equal(targetOf('NotebookEdit', { notebook_path: path.join(root, 'nb', 'x.ipynb') }), 'nb/x.ipynb');
  assert.equal(targetOf('Write', { file_path: 'src/rel.js' }), 'src/rel.js');
});

test('AC3 file tools give null for the root itself or a missing path', () => {
  assert.equal(targetOf('Read', { file_path: root }), null);
  assert.equal(targetOf('Read', {}), null);
  assert.equal(targetOf('Read', { file_path: '' }), null);
  assert.equal(targetOf('Read', undefined), null);
  assert.equal(targetOf('NotebookEdit', { file_path: path.join(root, 'x') }), null);
});

test('AC3 Glob/Grep give only the relative path', () => {
  assert.equal(targetOf('Grep', { pattern: 'p', path: path.join(root, 'src') }), 'src');
  assert.equal(targetOf('Glob', { pattern: 'p', path: 'test' }), 'test');
  assert.equal(targetOf('Glob', { pattern: 'p', path: root }), '.');
  assert.equal(targetOf('Grep', { pattern: 'p' }), null);
});

test('AC3 paths outside the root give null', () => {
  assert.equal(targetOf('Read', { file_path: `${root}-other${path.sep}x` }), null);
  assert.equal(targetOf('Read', { file_path: '../x' }), null);
  assert.equal(targetOf('Grep', { path: '..' }), null);
  assert.equal(targetOf('Write', { file_path: path.join(os.tmpdir(), 'elsewhere.js') }), null);
});

test('AC3 Bash gives only the first word, null for env assignments', () => {
  assert.equal(targetOf('Bash', { command: 'curl -H "Authorization: Bearer sk-SECRET" https://x' }), 'curl');
  assert.equal(targetOf('Bash', { command: '  git\tstatus' }), 'git');
  assert.equal(targetOf('Bash', { command: 'TOKEN=sk-SECRET gh pr list' }), null);
  assert.equal(targetOf('Bash', { command: '' }), null);
  assert.equal(targetOf('Bash', {}), null);
});

test('AC3 WebFetch gives only the hostname', () => {
  assert.equal(targetOf('WebFetch', { url: 'https://user:pw@api.example.com/p/secret?q=tok' }), 'api.example.com');
  assert.equal(targetOf('WebFetch', { url: 'not a url' }), null);
  assert.equal(targetOf('WebFetch', {}), null);
});

test('AC3 WebSearch and other tools give null', () => {
  assert.equal(targetOf('WebSearch', { query: 'sk-SECRET' }), null);
  assert.equal(targetOf('Task', { prompt: 'sk-SECRET', file_path: 'x.js' }), null);
  assert.equal(targetOf('mcp__x__y', { path: 'src' }), null);
});

test('AC3 control characters are stripped and the target is capped at 120 chars', () => {
  assert.equal(targetOf('Bash', { command: 'ec\u0000h\u001fo\u007f hi' }), 'echo');
  const long = 'a'.repeat(300);
  assert.equal(targetOf('Bash', { command: long }), 'a'.repeat(120));
  assert.equal(targetOf('Write', { file_path: `src/${long}` }).length, 120);
  const line = toLine(tool('Read', {}, { agent_id: `id\n${'b'.repeat(200)}` }), root, NOW);
  assert.equal(line.agent_id, `id${'b'.repeat(118)}`);
});

test('AC3 no sentinel secret reaches the line or the log file', () => {
  for (const input of SECRET_INPUTS()) {
    const line = toLine(input, root, NOW);
    assert.ok(line, `expected a line for ${input.tool_name ?? input.hook_event_name}`);
    assert.ok(!JSON.stringify(line).includes('sk-SECRET'), JSON.stringify(line));
  }
  const r = freshRoot();
  try {
    for (const input of SECRET_INPUTS()) {
      assert.equal(run(input, { env: { CLAUDE_PROJECT_DIR: r } }).code, 0);
    }
    const text = fs.readFileSync(logOf(r), 'utf8');
    assert.equal(text.trim().split('\n').length, SECRET_INPUTS().length);
    assert.ok(!text.includes('sk-SECRET'), text);
    assert.ok(!text.includes('/p/'), 'URL path leaked');
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

// ---------- AC4 CLI never interferes ----------

test('AC4a valid input appends exactly one JSON line', () => {
  const r = freshRoot();
  try {
    const input = tool('Edit', { file_path: path.join(r, 'src', 'x.js'), old_string: 'a', new_string: 'b' });
    const res = run(input, { env: { CLAUDE_PROJECT_DIR: r } });
    assert.equal(res.code, 0);
    assert.equal(res.stdout, '');
    assert.equal(res.stderr, '');
    const text = fs.readFileSync(logOf(r), 'utf8');
    assert.ok(text.endsWith('\n'));
    const lines = text.split('\n').filter(Boolean);
    assert.equal(lines.length, 1);
    const line = JSON.parse(lines[0]);
    assert.deepEqual(Object.keys(line), KEYS);
    assert.equal(line.target, 'src/x.js');
    assert.equal(text, JSON.stringify(line) + '\n');

    run(input, { env: { CLAUDE_PROJECT_DIR: r } });
    assert.equal(fs.readFileSync(logOf(r), 'utf8').split('\n').filter(Boolean).length, 2);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

test('AC4b-c invalid or empty stdin writes nothing', () => {
  const r = freshRoot();
  try {
    for (const raw of ['{not json', '', '   ', 'null', '[]']) {
      const res = run(null, { raw, env: { CLAUDE_PROJECT_DIR: r } });
      assert.equal(res.code, 0);
      assert.equal(res.stdout, '');
    }
    assert.equal(fs.existsSync(logOf(r)), false);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

test('AC4d empty or unset CLAUDE_PROJECT_DIR writes nothing', () => {
  const r = freshRoot();
  try {
    const input = tool('Read', { file_path: path.join(r, 'x') }, { cwd: r });
    const res1 = run(input, { env: { CLAUDE_PROJECT_DIR: '' }, cwd: r });
    const env = { ...process.env };
    delete env.CLAUDE_PROJECT_DIR;
    const res2 = spawnSync(process.execPath, [SCRIPT], { input: JSON.stringify(input), env, cwd: r, encoding: 'utf8' });
    for (const res of [res1, { code: res2.status, stdout: res2.stdout }]) {
      assert.equal(res.code, 0);
      assert.equal(res.stdout, '');
    }
    assert.equal(fs.existsSync(logOf(r)), false);
    assert.equal(fs.existsSync(path.join(r, 'activity.jsonl')), false);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

test('AC4e unwritable log writes nothing and does not create factory/', () => {
  const noFactory = freshRoot({ withFactory: false });
  const dirLog = freshRoot();
  try {
    const res1 = run(tool('Read', {}), { env: { CLAUDE_PROJECT_DIR: noFactory } });
    assert.equal(res1.code, 0);
    assert.equal(res1.stdout, '');
    assert.equal(fs.existsSync(path.join(noFactory, 'factory')), false);

    fs.mkdirSync(logOf(dirLog));
    const res2 = run(tool('Read', {}), { env: { CLAUDE_PROJECT_DIR: dirLog } });
    assert.equal(res2.code, 0);
    assert.equal(res2.stdout, '');
    assert.ok(fs.statSync(logOf(dirLog)).isDirectory());
    assert.deepEqual(fs.readdirSync(logOf(dirLog)), []);
    assert.equal(fs.existsSync(`${logOf(dirLog)}.1`), false);
  } finally {
    fs.rmSync(noFactory, { recursive: true, force: true });
    fs.rmSync(dirLog, { recursive: true, force: true });
  }
});

// ---------- AC5 fixed log path and rotation ----------

test('AC5 input cwd, transcript_path and file_path never change the log path', () => {
  const r = freshRoot();
  const other = freshRoot();
  try {
    const input = tool('Write', { file_path: path.join(other, 'factory', 'activity.jsonl'), content: 'x' }, {
      cwd: other,
      transcript_path: path.join(other, 'factory', 't.jsonl'),
    });
    assert.equal(run(input, { env: { CLAUDE_PROJECT_DIR: r }, cwd: other }).code, 0);
    assert.equal(fs.readFileSync(logOf(r), 'utf8').split('\n').filter(Boolean).length, 1);
    assert.deepEqual(fs.readdirSync(path.join(other, 'factory')), []);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
    fs.rmSync(other, { recursive: true, force: true });
  }
});

test('AC5 rotates to .1 when the new line would exceed the cap', () => {
  const r = freshRoot();
  try {
    assert.equal(MAX_BYTES, 1048576);
    fs.writeFileSync(logOf(r), 'x'.repeat(MAX_BYTES - 10));
    fs.writeFileSync(`${logOf(r)}.1`, 'old rotation');
    const line = toLine(tool('Read', { file_path: 'src/a.js' }), r, NOW);
    appendLine(r, line);
    assert.equal(fs.readFileSync(logOf(r), 'utf8'), JSON.stringify(line) + '\n');
    assert.equal(fs.statSync(`${logOf(r)}.1`).size, MAX_BYTES - 10);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

test('AC5 appends in place when the sum stays at or under the cap', () => {
  const r = freshRoot();
  try {
    const line = toLine(tool('Read', { file_path: 'src/a.js' }), r, NOW);
    const bytes = Buffer.byteLength(JSON.stringify(line) + '\n');
    fs.writeFileSync(logOf(r), 'x'.repeat(MAX_BYTES - bytes));
    appendLine(r, line);
    assert.equal(fs.statSync(logOf(r)).size, MAX_BYTES);
    assert.equal(fs.existsSync(`${logOf(r)}.1`), false);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
  }
});

test('AC5 appendLine creates the log when missing but never factory/', () => {
  const r = freshRoot();
  const noFactory = freshRoot({ withFactory: false });
  try {
    const line = toLine(tool('Read', {}), r, NOW);
    appendLine(r, line);
    assert.equal(fs.readFileSync(logOf(r), 'utf8'), JSON.stringify(line) + '\n');
    assert.throws(() => appendLine(noFactory, line));
    assert.equal(fs.existsSync(path.join(noFactory, 'factory')), false);
  } finally {
    fs.rmSync(r, { recursive: true, force: true });
    fs.rmSync(noFactory, { recursive: true, force: true });
  }
});

// ---------- AC6 repo wiring ----------

test('AC6 .gitignore ignores the activity log and lint checks the hook', () => {
  const gitignore = fs.readFileSync(path.join(REPO, '.gitignore'), 'utf8').split(/\r?\n/);
  assert.ok(gitignore.includes('factory/activity.jsonl*'));
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO, 'package.json'), 'utf8'));
  assert.ok(pkg.scripts.lint.includes('node --check factory/hooks/activity.mjs'));
});

test('AC6 README documents the optional hook for all five events', () => {
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const start = readme.indexOf('\n## Activity hook (optional)\n');
  assert.ok(start >= 0, 'missing heading');
  const rest = readme.slice(start + 1);
  const next = rest.indexOf('\n## ');
  const section = next === -1 ? rest : rest.slice(0, next);
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'SubagentStart', 'SubagentStop']) {
    assert.ok(section.includes(`"${event}"`), `missing ${event}`);
  }
  assert.ok(section.includes('"async": true'));
  assert.ok(section.includes('node \\"$CLAUDE_PROJECT_DIR/factory/hooks/activity.mjs\\"'));
  assert.equal(section.split('activity.mjs\\"').length - 1, 5, 'expected five registrations');
});

test('AC6 .claude/settings.json does not register the activity hook', () => {
  const settings = fs.readFileSync(path.join(REPO, '.claude', 'settings.json'), 'utf8');
  assert.ok(!settings.includes('activity.mjs'));
});
