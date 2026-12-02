import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { costLines, MAX_TRANSCRIPT_BYTES } from '../factory/hooks/activity.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(here, '..');
const SCRIPT = path.join(REPO, 'factory', 'hooks', 'activity.mjs');
const NOW = new Date('2026-01-02T03:04:05.000Z');
const COST_KEYS = ['ts', 'event', 'agent_type', 'agent_id', 'model', 'usd', 'tokens'];
const TOKEN_KEYS = ['input', 'cacheWrite5m', 'cacheWrite1h', 'cacheRead', 'output'];
const STOP_KEYS = ['ts', 'agent_type', 'agent_id', 'event', 'tool', 'target', 'ok'];

const PRICES = Object.freeze({
  'claude-opus-5-5': { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
  'claude-sonnet-5-5': { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 },
});

const META = { agent_type: 'builder', agent_id: 'a1', now: NOW };

// ---------- synthetic transcript helpers ----------

const usage = ({ input = 0, w1h = 0, w5m = 0, read = 0, output = 0 } = {}) => ({
  input_tokens: input,
  cache_creation_input_tokens: w1h + w5m,
  cache_read_input_tokens: read,
  output_tokens: output,
  cache_creation: { ephemeral_1h_input_tokens: w1h, ephemeral_5m_input_tokens: w5m },
});

const assistant = (model, id, u, text = 'hello') => ({
  type: 'assistant',
  message: { model, id, role: 'assistant', content: [{ type: 'text', text }], usage: u },
});

const jsonl = (rows) => rows.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

/** Fresh temp root with factory/ and a config.json (none when config is false); caller removes it. */
function freshRoot({ config = { prices: PRICES } } = {}) {
  const r = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-cost-'));
  fs.mkdirSync(path.join(r, 'factory'));
  if (config !== false) {
    const text = typeof config === 'string' ? config : JSON.stringify(config);
    fs.writeFileSync(path.join(r, 'factory', 'config.json'), text);
  }
  return r;
}

const logOf = (r) => path.join(r, 'factory', 'activity.jsonl');
const readLog = (r) => (fs.existsSync(logOf(r)) ? fs.readFileSync(logOf(r), 'utf8') : '');
const logLines = (r) => readLog(r).split('\n').filter(Boolean).map((l) => JSON.parse(l));

function run(input, root) {
  const r = spawnSync(process.execPath, [SCRIPT], {
    input: JSON.stringify(input),
    env: { ...process.env, CLAUDE_PROJECT_DIR: root },
    encoding: 'utf8',
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const stop = (extra = {}) => ({
  hook_event_name: 'SubagentStop',
  agent_type: 'builder',
  agent_id: 'agent-1',
  ...extra,
});

/** Writes a transcript into its own temp dir and returns its absolute path. */
function writeTranscript(text, name = 'agent-x.jsonl') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-tr-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, text);
  return file;
}

const GOOD_TRANSCRIPT = () =>
  jsonl([
    { type: 'user', message: { role: 'user', content: 'do it' } },
    assistant('claude-opus-5-5', 'm1', usage({ input: 1000, w1h: 2000, read: 3000, output: 400 })),
    assistant('claude-sonnet-5-5', 's1', usage({ input: 500, output: 100 })),
  ]);

const assertQuiet = (res) => {
  assert.equal(res.code, 0);
  assert.equal(res.stdout, '');
  assert.equal(res.stderr, '');
};

const rm = (...dirs) => dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));

// ---------- AC1 config prices ----------

test('AC1 factory/config.json has prices and keeps the other keys', () => {
  const config = JSON.parse(fs.readFileSync(path.join(REPO, 'factory', 'config.json'), 'utf8'));
  assert.deepEqual(config.prices['claude-opus-5-5'],
    { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 });
  assert.deepEqual(config.prices['claude-sonnet-5-5'],
    { input: 2, cacheWrite5m: 2.5, cacheWrite1h: 4, cacheRead: 0.1, output: 10 });
  assert.equal(config.tracker, 'github');
  assert.equal(config.maxReworkRounds, 2);
  assert.equal(config.maxGateRetries, 2);
  assert.equal(config.maxJobsPerRun, 10);
  assert.equal(config.dashboardPort, 8000);
  assert.deepEqual(config.reviewers, ['security', 'ux', 'ui', 'code']);
});

// ---------- AC2 summing and dedupe ----------

test('AC2 a message.id repeated on 3 lines is counted once', () => {
  const u = usage({ input: 10, w1h: 20, read: 30, output: 40 });
  const text = jsonl([
    assistant('claude-opus-5-5', 'dup', u, 'part 1'),
    assistant('claude-opus-5-5', 'dup', u, 'part 2'),
    assistant('claude-opus-5-5', 'dup', u, 'part 3'),
  ]);
  const [line] = costLines(text, PRICES, META);
  assert.deepEqual(line.tokens, { input: 10, cacheWrite5m: 0, cacheWrite1h: 20, cacheRead: 30, output: 40 });
});

test('AC2 the first line for an id wins and later ones are ignored', () => {
  const text = jsonl([
    assistant('claude-opus-5-5', 'dup', usage({ output: 5 })),
    assistant('claude-opus-5-5', 'dup', usage({ output: 999 })),
  ]);
  assert.equal(costLines(text, PRICES, META)[0].tokens.output, 5);
});

test('AC2 lines without a string message.id are each counted', () => {
  const text = jsonl([
    assistant('claude-opus-5-5', undefined, usage({ output: 5 })),
    assistant('claude-opus-5-5', undefined, usage({ output: 5 })),
    assistant('claude-opus-5-5', 7, usage({ output: 5 })),
  ]);
  assert.equal(costLines(text, PRICES, META)[0].tokens.output, 15);
});

test('AC2 sums every field per model', () => {
  const text = jsonl([
    assistant('claude-opus-5-5', 'a', usage({ input: 1, w1h: 2, read: 3, output: 4 })),
    assistant('claude-opus-5-5', 'b', usage({ input: 10, w1h: 20, read: 30, output: 40 })),
    assistant('claude-sonnet-5-5', 'c', usage({ input: 100, w1h: 200, read: 300, output: 400 })),
  ]);
  const lines = costLines(text, PRICES, META);
  assert.deepEqual(lines.map((l) => l.model), ['claude-opus-5-5', 'claude-sonnet-5-5']);
  assert.deepEqual(lines[0].tokens, { input: 11, cacheWrite5m: 0, cacheWrite1h: 22, cacheRead: 33, output: 44 });
  assert.deepEqual(lines[1].tokens, { input: 100, cacheWrite5m: 0, cacheWrite1h: 200, cacheRead: 300, output: 400 });
});

test('#47 AC2 5m-only writes fill cacheWrite5m and leave cacheWrite1h at 0', () => {
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ w5m: 700, output: 1 }))]);
  const [line] = costLines(text, PRICES, META);
  assert.deepEqual(Object.keys(line.tokens), TOKEN_KEYS);
  assert.deepEqual(line.tokens, { input: 0, cacheWrite5m: 700, cacheWrite1h: 0, cacheRead: 0, output: 1 });
});

test('#47 AC2 1h-only writes fill cacheWrite1h and leave cacheWrite5m at 0', () => {
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ w1h: 7, output: 1 }))]);
  const [line] = costLines(text, PRICES, META);
  assert.deepEqual(line.tokens, { input: 0, cacheWrite5m: 0, cacheWrite1h: 7, cacheRead: 0, output: 1 });
});

test('#47 AC2 mixed writes across two messages are summed per field after dedupe', () => {
  const text = jsonl([
    assistant('claude-opus-5-5', 'a', usage({ w5m: 100, w1h: 10 })),
    assistant('claude-opus-5-5', 'a', usage({ w5m: 100, w1h: 10 }), 'same message again'),
    assistant('claude-opus-5-5', 'b', usage({ w5m: 200, w1h: 20 })),
  ]);
  const [line] = costLines(text, PRICES, META);
  assert.deepEqual(line.tokens, { input: 0, cacheWrite5m: 300, cacheWrite1h: 30, cacheRead: 0, output: 0 });
});

test('#47 AC2 cache_creation_input_tokens is ignored when cache_creation is an object', () => {
  const u = {
    cache_creation_input_tokens: 9999,
    cache_creation: { ephemeral_5m_input_tokens: 3, ephemeral_1h_input_tokens: 4 },
  };
  const [line] = costLines(jsonl([assistant('claude-opus-5-5', 'a', u)]), PRICES, META);
  assert.equal(line.tokens.cacheWrite5m, 3);
  assert.equal(line.tokens.cacheWrite1h, 4);
});

test('#47 AC3 without a cache_creation object, cache_creation_input_tokens goes to cacheWrite5m', () => {
  const ab = jsonl([
    assistant('claude-opus-5-5', 'a', { input_tokens: 1, cache_creation_input_tokens: 50 }),
    assistant('claude-opus-5-5', 'b', { cache_creation_input_tokens: 5, cache_creation: null }),
  ]);
  const [abLine] = costLines(ab, PRICES, META);
  assert.equal(abLine.tokens.cacheWrite5m, 55);
  assert.equal(abLine.tokens.cacheWrite1h, 0);

  const c = jsonl([
    assistant('claude-opus-5-5', 'c', { cache_creation_input_tokens: 9, cache_creation: { ephemeral_5m_input_tokens: 9 } }),
  ]);
  assert.deepEqual(costLines(c, PRICES, META)[0].tokens,
    { input: 0, cacheWrite5m: 9, cacheWrite1h: 0, cacheRead: 0, output: 0 });

  for (const cacheCreation of [undefined, null, [], [1, 2], 42, 'x']) {
    const u = { cache_creation_input_tokens: 50, cache_creation: cacheCreation };
    const [line] = costLines(jsonl([assistant('claude-opus-5-5', 'f', u)]), PRICES, META);
    assert.equal(line.tokens.cacheWrite5m, 50, JSON.stringify(cacheCreation));
    assert.equal(line.tokens.cacheWrite1h, 0, JSON.stringify(cacheCreation));
  }
});

test('#47 AC3 a model with only cache writes gives a line, all-zero gives none', () => {
  const text = jsonl([
    assistant('claude-opus-5-5', 'a', usage({ w5m: 1 })),
    assistant('claude-sonnet-5-5', 'b', usage({ w1h: 1 })),
    assistant('claude-haiku-5-5', 'c', usage()),
  ]);
  const lines = costLines(text, PRICES, META);
  assert.deepEqual(lines.map((l) => l.model), ['claude-opus-5-5', 'claude-sonnet-5-5']);
});

test('AC2 missing, non-number, negative or non-finite token fields count as 0', () => {
  const rows = [
    { input_tokens: '100', output_tokens: -5, cache_read_input_tokens: null },
    { input_tokens: 1e400, output_tokens: NaN, cache_creation: { ephemeral_1h_input_tokens: -1, ephemeral_5m_input_tokens: '9' } },
    { cache_creation: { ephemeral_5m_input_tokens: -3, ephemeral_1h_input_tokens: null } },
    { input_tokens: 2, output_tokens: 3 },
  ].map((u, i) => assistant('claude-opus-5-5', `id${i}`, u));
  // JSON has no Infinity, so non-finite numbers are spliced into the raw text.
  const text = jsonl(rows)
    .replace('"input_tokens":null', '"input_tokens":1e400')
    .replace('"ephemeral_1h_input_tokens":null', '"ephemeral_1h_input_tokens":1e400');
  const [line] = costLines(text, PRICES, META);
  assert.deepEqual(line.tokens, { input: 2, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 3 });
});

test('AC2 skips non-assistant, malformed, blank and usage-less lines without throwing', () => {
  const text = jsonl([
    '',
    '   ',
    '{not json',
    'null',
    '42',
    '[1,2]',
    { type: 'user', message: { model: 'claude-opus-5-5', id: 'u', usage: usage({ output: 1000 }) } },
    { type: 'assistant' },
    { type: 'assistant', message: null },
    { type: 'assistant', message: { model: 'claude-opus-5-5', id: 'n1' } },
    { type: 'assistant', message: { model: 'claude-opus-5-5', id: 'n2', usage: 'lots' } },
    { type: 'assistant', message: { model: 'claude-opus-5-5', id: 'n3', usage: [1] } },
    { type: 'assistant', message: { model: 'claude-opus-5-5', id: 'n4', usage: null } },
    assistant('claude-opus-5-5', 'ok', usage({ output: 1 })),
  ]);
  const lines = costLines(text, PRICES, META);
  assert.equal(lines.length, 1);
  assert.deepEqual(lines[0].tokens, { input: 0, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 1 });
});

test('AC2 non-string or empty transcript text gives no lines', () => {
  for (const text of ['', undefined, null, 42, {}]) {
    assert.deepEqual(costLines(text, PRICES, META), []);
  }
});

// ---------- AC3 cost line shape and pricing ----------

test('AC3 returns one line per model with the exact keys in order and priced usd', () => {
  const text = jsonl([
    assistant('claude-opus-5-5-20261101', 'a', usage({ input: 1000, w1h: 2000, read: 3000, output: 400 })),
    assistant('claude-sonnet-5-5', 'b', usage({ input: 500, w1h: 100, read: 1000, output: 100 })),
    assistant('mystery-model-1', 'c', usage({ input: 1, output: 2 })),
  ]);
  const lines = costLines(text, PRICES, META);
  assert.equal(lines.length, 3);
  for (const line of lines) {
    assert.deepEqual(Object.keys(line), COST_KEYS);
    assert.deepEqual(Object.keys(line.tokens), TOKEN_KEYS);
    assert.equal(line.ts, '2026-01-02T03:04:05.000Z');
    assert.equal(line.event, 'cost');
    assert.equal(line.agent_type, 'builder');
    assert.equal(line.agent_id, 'a1');
  }
  // (1000*4 + 2000*8 + 3000*0.2 + 400*20) / 1e6 = 0.0286
  assert.equal(lines[0].model, 'claude-opus-5-5-20261101');
  assert.equal(lines[0].usd, 0.0286);
  // (500*2 + 100*4 + 1000*0.1 + 100*10) / 1e6 = 0.0025
  assert.equal(lines[1].usd, 0.0025);
  assert.equal(lines[2].model, 'mystery-model-1');
  assert.equal(lines[2].usd, null);
  assert.deepEqual(lines[2].tokens, { input: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 2 });
});

test('#47 AC4 usd prices all five token kinds', () => {
  // (1000*4 + 2000*5 + 1000*8 + 3000*0.2 + 400*20) / 1e6 = 0.0306
  const u = usage({ input: 1000, w5m: 2000, w1h: 1000, read: 3000, output: 400 });
  assert.equal(costLines(jsonl([assistant('claude-opus-5-5', 'a', u)]), PRICES, META)[0].usd, 0.0306);
  const usdOnly = (model, tokens) => costLines(jsonl([assistant(model, 'a', usage(tokens))]), PRICES, META)[0].usd;
  assert.equal(usdOnly('claude-opus-5-5', { w5m: 1e6 }), 5);
  assert.equal(usdOnly('claude-sonnet-5-5', { w5m: 1e6 }), 2.5);
  assert.equal(usdOnly('claude-opus-5-5', { w1h: 1e6 }), 8);
});

test('#47 AC4 a missing or invalid value for any of the five prices gives usd null with tokens filled', () => {
  const good = PRICES['claude-opus-5-5'];
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ input: 1, w5m: 2, w1h: 3, read: 4, output: 5 }))]);
  for (const field of TOKEN_KEYS) {
    const { [field]: _omitted, ...missing } = good;
    const invalid = ['5', -1, NaN, Infinity, null].map((v) => ({ ...good, [field]: v }));
    for (const entry of [missing, ...invalid]) {
      const [line] = costLines(text, { 'claude-opus-5-5': entry }, META);
      assert.equal(line.usd, null, `${field}: ${String(entry[field])}`);
      assert.deepEqual(line.tokens, { input: 1, cacheWrite5m: 2, cacheWrite1h: 3, cacheRead: 4, output: 5 });
    }
  }
});

test('AC3 usd is rounded to 4 decimals', () => {
  // 12345 * 4 / 1e6 = 0.04938
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ input: 12345 }))]);
  assert.equal(costLines(text, PRICES, META)[0].usd, 0.0494);
  const tiny = jsonl([assistant('claude-opus-5-5', 'a', usage({ input: 1 }))]);
  assert.equal(costLines(tiny, PRICES, META)[0].usd, 0);
});

test('AC3 a key matches only by equality or key + "-" prefix, longest wins', () => {
  const prices = {
    claude: { input: 1, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 },
    'claude-opus': { input: 2, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 },
    'claude-opus-5-5': { input: 3, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0, output: 0 },
  };
  const usdFor = (model) => costLines(jsonl([assistant(model, 'a', usage({ input: 1e6 }))]), prices, META)[0].usd;
  assert.equal(usdFor('claude-opus-5-5-20261101'), 3);
  assert.equal(usdFor('claude-opus-5-5'), 3);
  assert.equal(usdFor('claude-opus-4'), 2);
  assert.equal(usdFor('claude-sonnet'), 1);
  assert.equal(usdFor('claudette'), null);
  assert.equal(usdFor('claude-opus-5-50'), 2);
});

test('AC3 an incomplete or invalid price entry gives usd null', () => {
  const bad = [
    { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2 },
    { input: 4, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: '20' },
    { input: -1, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: Infinity, cacheWrite5m: 5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: 4, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: 4, cacheWrite5m: '5', cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: 4, cacheWrite5m: -5, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: 4, cacheWrite5m: NaN, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    { input: 4, cacheWrite5m: Infinity, cacheWrite1h: 8, cacheRead: 0.2, output: 20 },
    null,
    'cheap',
  ];
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ input: 10 }))]);
  for (const entry of bad) {
    const [line] = costLines(text, { 'claude-opus-5-5': entry }, META);
    assert.equal(line.usd, null, JSON.stringify(entry));
    assert.equal(line.tokens.input, 10);
  }
  for (const prices of [undefined, null, [], 'x']) {
    assert.equal(costLines(text, prices, META)[0].usd, null);
  }
});

test('AC3 a model whose totals are all 0 gives no line', () => {
  const text = jsonl([
    assistant('claude-sonnet-5-5', 'z', usage()),
    assistant('claude-opus-5-5', 'a', usage({ output: 1 })),
  ]);
  const lines = costLines(text, PRICES, META);
  assert.deepEqual(lines.map((l) => l.model), ['claude-opus-5-5']);
});

test('AC3 agent_id is cleaned and now defaults to the current time', () => {
  const text = jsonl([assistant('claude-opus-5-5', 'a', usage({ output: 1 }))]);
  const [line] = costLines(text, PRICES, { agent_type: 'builder', agent_id: `id\n${'b'.repeat(200)}` });
  assert.equal(line.agent_id, `id${'b'.repeat(118)}`);
  assert.ok(Math.abs(Date.parse(line.ts) - Date.now()) < 5000);
  const [noId] = costLines(text, PRICES, { agent_type: 'builder', agent_id: 42, now: NOW });
  assert.equal(noId.agent_id, null);
});

// ---------- AC4 hook wiring ----------

test('AC4 SubagentStop from a factory role logs the stop line then cost lines with one ts', () => {
  const r = freshRoot();
  const tr = writeTranscript(GOOD_TRANSCRIPT());
  try {
    assertQuiet(run(stop({ agent_transcript_path: tr }), r));
    const lines = logLines(r);
    assert.equal(lines.length, 3);
    const [stopLine, opus, sonnet] = lines;
    assert.deepEqual(Object.keys(stopLine), STOP_KEYS);
    assert.equal(stopLine.event, 'SubagentStop');
    assert.equal(stopLine.agent_type, 'builder');
    assert.equal(stopLine.agent_id, 'agent-1');
    for (const line of [opus, sonnet]) {
      assert.deepEqual(Object.keys(line), COST_KEYS);
      assert.equal(line.event, 'cost');
      assert.equal(line.ts, stopLine.ts);
      assert.equal(line.agent_type, 'builder');
      assert.equal(line.agent_id, 'agent-1');
    }
    assert.equal(opus.model, 'claude-opus-5-5');
    assert.equal(opus.usd, 0.0286);
    assert.equal(sonnet.model, 'claude-sonnet-5-5');
    assert.equal(sonnet.usd, 0.002);
  } finally {
    rm(r, path.dirname(tr));
  }
});

test('AC4 main, non-factory agents and SubagentStart write no cost line', () => {
  const tr = writeTranscript(GOOD_TRANSCRIPT());
  const cases = [
    { input: stop({ agent_type: undefined, agent_transcript_path: tr }), stopLines: 1 },
    { input: stop({ agent_type: '', agent_transcript_path: tr }), stopLines: 1 },
    { input: stop({ agent_type: 'general-purpose', agent_transcript_path: tr }), stopLines: 0 },
    { input: stop({ hook_event_name: 'SubagentStart', agent_transcript_path: tr }), stopLines: 1 },
  ];
  try {
    for (const { input, stopLines } of cases) {
      const r = freshRoot();
      try {
        assertQuiet(run(input, r));
        const lines = logLines(r);
        assert.equal(lines.length, stopLines, JSON.stringify(input));
        assert.ok(lines.every((l) => l.event !== 'cost'));
      } finally {
        rm(r);
      }
    }
  } finally {
    rm(path.dirname(tr));
  }
});

test('#47 AC5 SubagentStop with 5m writes logs cost lines in the new shape with 5m priced', () => {
  const r = freshRoot();
  const tr = writeTranscript(jsonl([
    { type: 'user', message: { role: 'user', content: 'do it' } },
    assistant('claude-opus-5-5', 'm1', usage({ input: 1000, w5m: 2000, w1h: 1000, read: 3000, output: 400 })),
    assistant('claude-sonnet-5-5', 's1', usage({ w5m: 1e6 })),
  ]));
  try {
    assertQuiet(run(stop({ agent_transcript_path: tr }), r));
    const [stopLine, opus, sonnet, ...rest] = logLines(r);
    assert.equal(rest.length, 0);
    assert.deepEqual(Object.keys(stopLine), STOP_KEYS);
    assert.equal(stopLine.event, 'SubagentStop');
    for (const line of [opus, sonnet]) {
      assert.deepEqual(Object.keys(line), COST_KEYS);
      assert.deepEqual(Object.keys(line.tokens), TOKEN_KEYS);
      assert.equal(line.event, 'cost');
      assert.equal(line.ts, stopLine.ts);
    }
    assert.deepEqual(opus.tokens, { input: 1000, cacheWrite5m: 2000, cacheWrite1h: 1000, cacheRead: 3000, output: 400 });
    assert.equal(opus.usd, 0.0306);
    assert.deepEqual(sonnet.tokens, { input: 0, cacheWrite5m: 1e6, cacheWrite1h: 0, cacheRead: 0, output: 0 });
    assert.equal(sonnet.usd, 2.5);
  } finally {
    rm(r, path.dirname(tr));
  }
});

test('AC4 Git Bash style /c/... transcript paths work on Windows', { skip: process.platform !== 'win32' }, () => {
  const r = freshRoot();
  const tr = writeTranscript(GOOD_TRANSCRIPT());
  try {
    const msys = tr.replace(/\\/g, '/').replace(/^([a-zA-Z]):/, (_, d) => `/${d.toLowerCase()}`);
    assertQuiet(run(stop({ agent_transcript_path: msys }), r));
    assert.equal(logLines(r).filter((l) => l.event === 'cost').length, 2);
  } finally {
    rm(r, path.dirname(tr));
  }
});

// ---------- AC5 guarded read and failure modes ----------

function assertStopOnly(r, input) {
  assertQuiet(run(input, r));
  const lines = logLines(r);
  assert.equal(lines.length, 1, JSON.stringify(input));
  assert.equal(lines[0].event, 'SubagentStop');
}

test('AC5 bad transcript paths log only the stop line', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'activity-bad-'));
  const good = path.join(dir, 'good.jsonl');
  fs.writeFileSync(good, GOOD_TRANSCRIPT());
  const wrongExt = path.join(dir, 'agent.json');
  fs.writeFileSync(wrongExt, GOOD_TRANSCRIPT());
  const asDir = path.join(dir, 'folder.jsonl');
  fs.mkdirSync(asDir);
  const paths = [undefined, 42, null, '', 'good.jsonl', path.relative(process.cwd(), good), wrongExt, asDir,
    path.join(dir, 'missing.jsonl')];
  try {
    for (const p of paths) {
      const r = freshRoot();
      try {
        assertStopOnly(r, stop({ agent_transcript_path: p }));
      } finally {
        rm(r);
      }
    }
  } finally {
    rm(dir);
  }
});

test('AC5 a transcript larger than 50 MiB is not read', () => {
  assert.equal(MAX_TRANSCRIPT_BYTES, 52428800);
  const r = freshRoot();
  const big = writeTranscript(GOOD_TRANSCRIPT(), 'big.jsonl');
  const edge = writeTranscript(GOOD_TRANSCRIPT(), 'edge.jsonl');
  try {
    fs.truncateSync(big, MAX_TRANSCRIPT_BYTES + 1);
    assertStopOnly(r, stop({ agent_transcript_path: big }));

    // Exactly at the cap is still read (trailing NUL padding is one malformed line).
    const r2 = freshRoot();
    try {
      fs.truncateSync(edge, MAX_TRANSCRIPT_BYTES);
      assertQuiet(run(stop({ agent_transcript_path: edge }), r2));
      assert.equal(logLines(r2).filter((l) => l.event === 'cost').length, 2);
    } finally {
      rm(r2);
    }
  } finally {
    rm(r, path.dirname(big), path.dirname(edge));
  }
});

test('AC5 a symlinked transcript is refused', (t) => {
  const r = freshRoot();
  const tr = writeTranscript(GOOD_TRANSCRIPT());
  const link = path.join(path.dirname(tr), 'link.jsonl');
  try {
    try {
      fs.symlinkSync(tr, link, 'file');
    } catch (err) {
      if (err.code === 'EPERM' || err.code === 'EACCES') {
        t.skip('symlinks need extra rights on this machine');
        return;
      }
      throw err;
    }
    assertStopOnly(r, stop({ agent_transcript_path: link }));
  } finally {
    rm(r, path.dirname(tr));
  }
});

test('AC5 a missing or bad config still logs cost lines with usd null', () => {
  const tr = writeTranscript(GOOD_TRANSCRIPT());
  const configs = [false, '{not json', JSON.stringify({ tracker: 'github' }),
    JSON.stringify({ prices: [] }), JSON.stringify({ prices: 'cheap' }), JSON.stringify({ prices: null }), 'null'];
  try {
    for (const config of configs) {
      const r = freshRoot({ config });
      try {
        assertQuiet(run(stop({ agent_transcript_path: tr }), r));
        const lines = logLines(r);
        assert.equal(lines[0].event, 'SubagentStop');
        const costs = lines.slice(1);
        assert.equal(costs.length, 2, String(config));
        assert.ok(costs.every((l) => l.event === 'cost' && l.usd === null && l.tokens.input > 0));
      } finally {
        rm(r);
      }
    }
  } finally {
    rm(path.dirname(tr));
  }
});

// ---------- AC6 no leaks ----------

test('AC6 no transcript text, prompt, tool input or path reaches the log', () => {
  const r = freshRoot();
  const name = 'agent-MARKER-FILENAME.jsonl';
  const text = jsonl([
    { type: 'user', message: { role: 'user', content: 'MARKER-USER-PROMPT' } },
    {
      type: 'assistant',
      message: {
        model: 'claude-opus-5-5',
        id: 'm1',
        content: [
          { type: 'text', text: 'MARKER-ASSISTANT-TEXT' },
          { type: 'tool_use', name: 'Bash', input: { command: 'echo MARKER-TOOL-INPUT' } },
        ],
        usage: usage({ input: 10, output: 5 }),
      },
    },
    assistant('MARKER model with spaces', 'm2', usage({ input: 10 })),
    assistant('x'.repeat(121), 'm3', usage({ input: 10 })),
    assistant('MARKER-\u0000ctl', 'm4', usage({ input: 10 })),
    assistant(42, 'm5', usage({ input: 10 })),
  ]);
  const tr = writeTranscript(text, name);
  try {
    assertQuiet(run(stop({ agent_transcript_path: tr, last_assistant_message: 'MARKER-LAST' }), r));
    const log = readLog(r);
    for (const marker of ['MARKER', tr, tr.replace(/\\/g, '/'), name, path.dirname(tr)]) {
      assert.ok(!log.includes(marker), `leaked ${marker}`);
    }
    const costs = logLines(r).filter((l) => l.event === 'cost');
    assert.deepEqual(costs.map((l) => l.model), ['claude-opus-5-5']);
  } finally {
    rm(r, path.dirname(tr));
  }
});

test('AC6 model ids must match the safe pattern', () => {
  const ok = ['claude-opus-5-5', 'a', 'v1.2:x@y_z-9', 'm'.repeat(120)];
  const bad = ['', 'has space', 'm'.repeat(121), 'semi;colon', 'slash/x', 'new\nline'];
  const rows = [...ok, ...bad].map((m, i) => assistant(m, `id${i}`, usage({ input: 1 })));
  const lines = costLines(jsonl(rows), PRICES, META);
  assert.deepEqual(lines.map((l) => l.model), ok);
});

// ---------- AC7 docs ----------

test('AC7 README activity section mentions cost lines and config prices', () => {
  const readme = fs.readFileSync(path.join(REPO, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
  const start = readme.indexOf('\n## Activity hook (optional)\n');
  assert.ok(start >= 0, 'missing heading');
  const rest = readme.slice(start + 1);
  const next = rest.indexOf('\n## ');
  const section = next === -1 ? rest : rest.slice(0, next);
  assert.match(section, /SubagentStop[^\n]*\n?[^\n]*`cost`/);
  assert.ok(section.includes('`factory/config.json`'));
});
