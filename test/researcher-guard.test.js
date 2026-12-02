import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.resolve(here, '..', 'factory', 'hooks', 'researcher-guard.mjs');
const SETTINGS = path.resolve(here, '..', '.claude', 'settings.json');

let root;

before(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'rguard-'));
  fs.mkdirSync(path.join(root, 'factory', 'jobs', '007-researcher-agent'), { recursive: true });
  fs.mkdirSync(path.join(root, 'factory', 'epics', '8'), { recursive: true });
  fs.mkdirSync(path.join(root, 'factory', 'proposals'), { recursive: true });
  fs.mkdirSync(path.join(root, '.claude'), { recursive: true });
  fs.writeFileSync(
    path.join(root, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['WebSearch', 'WebFetch(domain:api.github.com)', 'WebFetch(domain:www.npmjs.com)', 'Edit(factory/**)'] },
    }),
  );
});

after(() => fs.rmSync(root, { recursive: true, force: true }));

function run(input, { raw, env } = {}) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: raw ?? JSON.stringify(input),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root, ...env },
    encoding: 'utf8',
  });
  return { code: r.status, stderr: r.stderr };
}

const researcher = (file, tool = 'Write') => ({
  hook_event_name: 'PreToolUse',
  agent_type: 'researcher',
  tool_name: tool,
  tool_input: { file_path: file, content: 'x' },
});

test('allows researcher writing its job research.md', () => {
  const r = run(researcher(path.join(root, 'factory', 'jobs', '007-researcher-agent', 'research.md')));
  assert.equal(r.code, 0, r.stderr);
});

test('allows researcher writing epic and proposal research files', () => {
  assert.equal(run(researcher(path.join(root, 'factory', 'epics', '8', 'research.md'))).code, 0);
  assert.equal(run(researcher(path.join(root, 'factory', 'proposals', 'dark-mode-research.md'))).code, 0);
});

test('allows Edit of its own research.md', () => {
  const r = run(researcher(path.join(root, 'factory', 'jobs', '007-researcher-agent', 'research.md'), 'Edit'));
  assert.equal(r.code, 0, r.stderr);
});

test('blocks researcher writing factory scripts', () => {
  for (const rel of ['factory/pr.mjs', 'factory/tracker/index.mjs', 'factory/board.json', '.claude/settings.json', 'src/server.js']) {
    const r = run(researcher(path.join(root, rel)));
    assert.equal(r.code, 2, rel);
    assert.match(r.stderr, /researcher-guard: blocked/);
  }
});

test('blocks other files inside the job folder', () => {
  for (const name of ['spec.md', 'intake.md', 'research.md.bak']) {
    const r = run(researcher(path.join(root, 'factory', 'jobs', '007-researcher-agent', name)));
    assert.equal(r.code, 2, name);
  }
});

test('blocks path traversal and outside-project paths', () => {
  const trav = path.join(root, 'factory', 'jobs', '007-researcher-agent', '..', '..', 'pr.mjs');
  assert.equal(run(researcher(trav)).code, 2);
  assert.equal(run(researcher(path.join(os.tmpdir(), 'research.md'))).code, 2);
});

test('blocks a job folder that does not exist yet', () => {
  const r = run(researcher(path.join(root, 'factory', 'jobs', '999-made-up', 'research.md')));
  assert.equal(r.code, 2);
  assert.match(r.stderr, /does not exist/);
});

test('blocks malformed names', () => {
  for (const rel of ['factory/jobs/7-x/research.md', 'factory/epics/0/research.md', 'factory/proposals/research.md', 'factory/proposals/a/b-research.md']) {
    assert.equal(run(researcher(path.join(root, rel))).code, 2, rel);
  }
});

test('fails closed for the researcher on bad input', () => {
  assert.equal(run(null, { raw: 'not json' }).code, 2);
  assert.equal(run({ agent_type: 'researcher', tool_name: 'Write', tool_input: {} }).code, 2);
  const noRoot = run(researcher(path.join(root, 'factory', 'epics', '8', 'research.md')), { env: { CLAUDE_PROJECT_DIR: '' } });
  assert.equal(noRoot.code, 2);
});

test('accepts Git Bash style /c/ paths on Windows', { skip: process.platform !== 'win32' }, () => {
  const msys = (p) => p.replace(/\\/g, '/').replace(/^([A-Za-z]):/, (_, d) => `/${d.toLowerCase()}`);
  const ok = run(researcher(msys(path.join(root, 'factory', 'epics', '8', 'research.md'))));
  assert.equal(ok.code, 0, ok.stderr);
  assert.equal(run(researcher(msys(path.join(root, 'factory', 'pr.mjs')))).code, 2);
});

test('ignores other agents and the main session', () => {
  const file = path.join(root, 'factory', 'pr.mjs');
  assert.equal(run({ agent_type: 'builder', tool_name: 'Write', tool_input: { file_path: file } }).code, 0);
  assert.equal(run({ tool_name: 'Write', tool_input: { file_path: file } }).code, 0);
});

test('blocks a symlinked job folder', (t) => {
  const real = path.join(root, 'elsewhere');
  fs.mkdirSync(real, { recursive: true });
  const link = path.join(root, 'factory', 'jobs', '008-linked-job');
  try {
    fs.symlinkSync(real, link, 'junction');
  } catch {
    t.skip('symlinks not permitted here');
    return;
  }
  assert.equal(run(researcher(path.join(link, 'research.md'))).code, 2);
});

const fetch = (url) => ({
  hook_event_name: 'PreToolUse',
  agent_type: 'researcher',
  tool_name: 'WebFetch',
  tool_input: { url, prompt: 'summarise' },
});

test('allows researcher fetching allowlisted domains', () => {
  for (const url of ['https://api.github.com/repos/nodejs/node', 'https://www.npmjs.com/package/x', 'http://api.github.com/x', 'https://API.GitHub.com./search']) {
    const r = run(fetch(url));
    assert.equal(r.code, 0, `${url}: ${r.stderr}`);
  }
});

test('blocks researcher fetching other domains, lookalikes and subdomains', () => {
  for (const url of ['https://example.com', 'https://github.com.evil.example/x', 'https://evilapi.github.com/x', 'https://npmjs.com/x', 'https://sub.api.github.com/x']) {
    const r = run(fetch(url));
    assert.equal(r.code, 2, url);
    assert.match(r.stderr, /may fetch only domains allowlisted/);
  }
});

test('blocks local, credentialed, odd-port and non-http URLs', () => {
  for (const url of ['http://localhost:8000/', 'http://127.0.0.1/', 'http://[::1]/', 'http://169.254.169.254/latest/meta-data', 'file:///C:/secret.txt', 'https://user:pw@api.github.com/', 'https://api.github.com:8443/', 'not a url', '']) {
    assert.equal(run(fetch(url)).code, 2, JSON.stringify(url));
  }
});

test('fetch fails closed when the allowlist cannot be read', () => {
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), 'rguard-bare-'));
  try {
    const r = run(fetch('https://api.github.com/'), { env: { CLAUDE_PROJECT_DIR: bare } });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /cannot read the domain allowlist/);
  } finally {
    fs.rmSync(bare, { recursive: true, force: true });
  }
});

test('other agents may fetch anything', () => {
  assert.equal(run({ ...fetch('https://example.com'), agent_type: 'reviewer-security' }).code, 0);
  assert.equal(run({ tool_name: 'WebFetch', tool_input: { url: 'https://example.com' } }).code, 0);
});

test('settings.json wires the guard as a PreToolUse hook on write tools and WebFetch', () => {
  const s = JSON.parse(fs.readFileSync(SETTINGS, 'utf8'));
  const entries = s.hooks?.PreToolUse ?? [];
  const hit = entries.find((e) => e.hooks?.some((h) => h.type === 'command' && h.command.includes('factory/hooks/researcher-guard.mjs')));
  assert.ok(hit, 'researcher-guard hook missing from .claude/settings.json');
  for (const tool of ['Write', 'Edit', 'MultiEdit', 'NotebookEdit', 'WebFetch']) {
    assert.ok(hit.matcher.split('|').includes(tool), `matcher lacks ${tool}`);
  }
});

test('the real settings.json allowlist is non-empty and has no wildcards', async () => {
  const { loadFetchDomains } = await import(pathToFileURL(SCRIPT).href);
  const domains = loadFetchDomains(path.resolve(here, '..'));
  assert.ok(domains.length > 0);
  for (const d of domains) assert.match(d, /^[a-z0-9-]+(\.[a-z0-9-]+)+$/);
});
