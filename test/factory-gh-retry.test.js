import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyGhError, ghRunner, createTracker } from '../factory/tracker/github.mjs';
import { gh } from '../factory/pr.mjs';

const PREFIX = '🏭 **factory:** ';
const noSleep = async () => {};

// Error objects shaped like the ones execFile rejects with when `gh` fails.
const ghError = (stderr, extra = {}) =>
  Object.assign(new Error(`Command failed: gh api repos/o/r/issues\n${stderr}`), { stderr, code: 1, ...extra });
const ambiguousError = () =>
  ghError('read tcp 10.0.0.2:5123->140.82.112.6:443: wsarecv: An existing connection was forcibly closed by the remote host.');
const connectError = () => ghError('dial tcp 140.82.112.6:443: connect: connection refused');
const otherError = () => ghError('HTTP 422: Validation Failed (https://docs.github.com/rest)');

// ---------------------------------------------------------------- AC1

const CASES = [
  ['connect', 'tls: first record does not look like a TLS handshake'],
  ['connect', 'Get "https://api.github.com/graphql": net/http: TLS handshake timeout'],
  ['connect', 'dial tcp 140.82.112.6:443: connect: connection refused'],
  ['connect', 'Post "https://api.github.com/repos/o/r/issues": dial tcp 140.82.112.6:443: i/o timeout'],
  ['connect', 'dial tcp: lookup api.github.com: no such host'],
  ['connect', 'dial tcp 140.82.112.6:443: connectex: No connection could be made because the target machine actively refused it.'],
  ['ambiguous', 'read tcp 10.0.0.2:5123->140.82.112.6:443: wsarecv: An existing connection was forcibly closed by the remote host.'],
  ['ambiguous', 'read: connection reset by peer'],
  ['ambiguous', 'ECONNRESET'],
  ['ambiguous', 'unexpected EOF'],
  ['ambiguous', 'read tcp 10.0.0.2:5123->140.82.112.6:443: i/o timeout'],
  ['ambiguous', 'net/http: request canceled (Client.Timeout exceeded while awaiting headers)'],
  ['ambiguous', 'write tcp 10.0.0.2:5123->140.82.112.6:443: write: broken pipe'],
  ['ambiguous', 'HTTP 502: Bad Gateway (https://api.github.com/repos/o/r/issues)'],
  ['ambiguous', 'HTTP 503: Service Unavailable'],
  ['ambiguous', 'HTTP 504: Gateway Timeout'],
  ['other', 'HTTP 422: Validation Failed (https://docs.github.com/rest/issues)'],
  ['other', 'HTTP 404: Not Found (https://api.github.com/repos/o/r/issues/999)'],
  ['other', 'HTTP 401: Bad credentials (https://api.github.com/user)'],
  ['other', 'To get started with GitHub CLI, please run:  gh auth login'],
];

test('AC1 classifyGhError: table of stderr strings', () => {
  for (const [expected, stderr] of CASES) {
    assert.equal(classifyGhError({ stderr, message: 'Command failed: gh api x' }), expected, stderr);
  }
});

test('AC1 classifyGhError: ignores err.message (user text on the command line)', () => {
  const err = ghError('HTTP 422: Validation Failed');
  err.message = 'Command failed: gh api repos/o/r/issues/7/comments -X POST -f body=dial tcp: connection refused, i/o timeout';
  assert.equal(classifyGhError(err), 'other');
  assert.equal(classifyGhError({ message: 'Command failed: gh api -f body=connection refused' }), 'other');
});

test('AC1 classifyGhError: falls back to err.code only when stderr is empty', () => {
  assert.equal(classifyGhError({ code: 'ENOENT', message: 'spawn gh ENOENT' }), 'other');
  assert.equal(classifyGhError({ stderr: '', code: 'ECONNRESET' }), 'ambiguous');
  assert.equal(classifyGhError({ stderr: '', code: 'ETIMEDOUT' }), 'ambiguous');
  assert.equal(classifyGhError({ stderr: '', code: 'ECONNREFUSED' }), 'connect');
  assert.equal(classifyGhError({ stderr: '', code: 1 }), 'other');
  assert.equal(classifyGhError(undefined), 'other');
  assert.equal(classifyGhError(null), 'other');
});

// ---------------------------------------------------------------- AC2

/** Fake exec: throws the queued errors in order, then returns stdout. */
function fakeExec(errors, stdout = 'ok\n') {
  const queue = [...errors];
  const calls = [];
  const exec = async (args) => {
    calls.push(args);
    if (queue.length) throw queue.shift();
    return stdout;
  };
  return { exec, calls };
}

test('AC2 ghRunner: connect failure then success returns stdout, idempotent or not', async () => {
  for (const idempotent of [undefined, false, true]) {
    const { exec, calls } = fakeExec([connectError()]);
    const sleeps = [];
    const out = await ghRunner(['api', 'x'], { idempotent, exec, sleep: async (ms) => { sleeps.push(ms); } });
    assert.equal(out, 'ok\n');
    assert.equal(calls.length, 2);
    assert.deepEqual(sleeps, [1000]);
  }
});

test('AC2 ghRunner: ambiguous failure is not retried by default or with idempotent:false', async () => {
  for (const opts of [{}, { idempotent: false }]) {
    const err = ambiguousError();
    const { exec, calls } = fakeExec([err]);
    await assert.rejects(() => ghRunner(['api', 'x'], { ...opts, exec, sleep: noSleep }), (e) => e === err);
    assert.equal(calls.length, 1);
  }
});

test('AC2 ghRunner: ambiguous failure is retried when idempotent:true', async () => {
  const { exec, calls } = fakeExec([ambiguousError(), ghError('HTTP 503: Service Unavailable')]);
  const out = await ghRunner(['api', 'x'], { idempotent: true, exec, sleep: noSleep });
  assert.equal(out, 'ok\n');
  assert.equal(calls.length, 3);
});

test('AC2 ghRunner: other failure is thrown after one call', async () => {
  const err = otherError();
  const { exec, calls } = fakeExec([err]);
  await assert.rejects(() => ghRunner(['api', 'x'], { idempotent: true, exec, sleep: noSleep }), (e) => e === err);
  assert.equal(calls.length, 1);
});

test('AC2 ghRunner: persistent connect failure throws the original error after retries + 1 calls', async () => {
  const errors = Array.from({ length: 10 }, connectError);
  const { exec, calls } = fakeExec(errors);
  const sleeps = [];
  await assert.rejects(
    () => ghRunner(['api', 'x'], { exec, sleep: async (ms) => { sleeps.push(ms); } }),
    (e) => e === errors[3] && /connection refused/.test(e.stderr),
  );
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [1000, 2000, 4000]);

  const second = fakeExec(Array.from({ length: 10 }, connectError));
  await assert.rejects(() => ghRunner(['api', 'x'], { retries: 1, exec: second.exec, sleep: noSleep }));
  assert.equal(second.calls.length, 2);
});

test('AC2 ghRunner: passes args through and resolves to stdout string', async () => {
  const { exec, calls } = fakeExec([], '{"a":1}\n');
  assert.equal(await ghRunner(['repo', 'view'], { exec }), '{"a":1}\n');
  assert.deepEqual(calls, [['repo', 'view']]);
});

test('AC7 pr.mjs gh() forwards options to ghRunner and trims stdout', async () => {
  const { exec, calls } = fakeExec([ambiguousError()], '  https://github.com/o/r/pull/1 \n');
  assert.equal(await gh(['pr', 'view', 'b'], { idempotent: true, exec, sleep: noSleep }), 'https://github.com/o/r/pull/1');
  assert.equal(calls.length, 2);
});

// ------------------------------------------------- stateful fake GitHub

/**
 * In-memory GitHub behind a fake `run(args, opts)`. Records every call with its
 * method, path and opts. `faults` inject failures: mode 'after' applies the
 * request and then throws (the "succeeded but the connection dropped" case),
 * mode 'before' throws without applying it.
 */
function fakeGitHub({ faults = [], issues = [], comments = {} } = {}) {
  const state = {
    issues: issues.map((i) => ({ ...i })),
    subIssues: new Map(),
    comments: new Map(Object.entries(comments).map(([n, list]) => [Number(n), [...list]])),
    nextNumber: 10,
    nextId: 9000,
  };
  const pending = faults.map((f) => ({ times: 1, ...f }));
  const calls = [];

  const parse = (args) => {
    if (args[0] !== 'api') return { method: 'CLI', path: args.join(' '), fields: {} };
    const path = args[1].replace(/^repos\/o\/r\//, '');
    const rest = args.slice(2);
    let method = null;
    const fields = {};
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '-X') method = rest[++i];
      else if (rest[i] === '-f' || rest[i] === '-F') {
        const [key, ...value] = rest[++i].split('=');
        const v = value.join('=');
        if (key.endsWith('[]')) fields[key] = [...(fields[key] ?? []), v];
        else fields[key] = v;
      }
    }
    return { method: method ?? (Object.keys(fields).length ? 'POST' : 'GET'), path, fields };
  };

  const issueByNumber = (n) => state.issues.find((i) => i.number === Number(n));

  const handle = ({ method, path, fields }) => {
    let m;
    if (method === 'CLI') return 'o/r\n';
    if (method === 'POST' && path === 'issues') {
      const issue = {
        number: state.nextNumber++, id: state.nextId++, title: fields.title, body: fields.body,
        labels: (fields['labels[]'] ?? []).map((name) => ({ name })), state: 'open',
        html_url: `https://github.com/o/r/issues/${state.nextNumber - 1}`, created_at: new Date().toISOString(),
      };
      state.issues.push(issue);
      return issue;
    }
    if ((m = path.match(/^issues\/(\d+)\/sub_issues$/))) {
      const parent = Number(m[1]);
      const list = state.subIssues.get(parent) ?? [];
      if (method === 'GET') return list.map(issueByNumber);
      const child = state.issues.find((i) => i.id === Number(fields.sub_issue_id));
      child.parent_issue_url = `https://api.github.com/repos/o/r/issues/${parent}`;
      state.subIssues.set(parent, [...list, child.number]);
      return issueByNumber(parent);
    }
    if ((m = path.match(/^issues\/(\d+)\/comments(\?.*)?$/))) {
      const n = Number(m[1]);
      const list = state.comments.get(n) ?? [];
      if (method === 'GET') return list;
      const c = { id: list.length + 1, body: fields.body, user: { login: 'bot' }, created_at: new Date().toISOString() };
      state.comments.set(n, [...list, c]);
      return c;
    }
    if (path.startsWith('issues?')) {
      const label = decodeURIComponent(path.match(/labels=([^&]*)/)?.[1] ?? '');
      return state.issues
        .filter((i) => !label || i.labels.some((l) => l.name === label))
        .sort((a, b) => b.number - a.number);
    }
    if ((m = path.match(/^issues\/(\d+)$/))) return issueByNumber(m[1]) ?? {};
    if (/\/labels/.test(path) || /\/dependencies\/blocked_by$/.test(path)) return method === 'GET' ? [] : {};
    throw new Error(`fake GitHub: unrouted ${method} ${path}`);
  };

  const run = async (args, opts) => {
    const req = parse(args);
    calls.push({ ...req, args, opts });
    const fault = pending.find((f) => f.times > 0 && f.method === req.method && f.path.test(req.path));
    if (fault) {
      fault.times--;
      if (fault.mode === 'after') handle(req);
      throw fault.error();
    }
    const out = handle(req);
    return typeof out === 'string' ? out : JSON.stringify(out ?? {});
  };

  const count = (method, re) => calls.filter((c) => c.method === method && re.test(c.path)).length;
  return { run, calls, state, count };
}

const CREATE = /^issues$/;
const LINK = /^issues\/2\/sub_issues$/;
const tracker = (gh, extra = {}) => createTracker({ run: gh.run, repo: 'o/r', sleep: noSleep, ...extra });

// ---------------------------------------------------------------- AC3

test('AC3 tracker marks reads, label changes, links and dependencies idempotent, creates and comments not', async () => {
  const fake = fakeGitHub({ issues: [{ number: 2, id: 2002, title: 'Epic', labels: [{ name: 'factory:epic' }], state: 'open' }] });
  const t = createTracker({ run: fake.run, sleep: noSleep }); // no repo: exercises `repo view`
  const child = await t.createChild('2', 'Step', 'body');
  const other = await t.create('Other', 'body', 'feature');
  await t.ready();
  await t.get(String(child.number));
  await t.children('2');
  await t.block(String(child.number), String(other.number));
  await t.start(String(child.number));

  const idempotent = (c) => c.opts?.idempotent === true;
  const expectIdempotent = fake.calls.filter((c) =>
    c.method === 'CLI' || c.method === 'GET' || c.method === 'DELETE'
    || (c.method === 'POST' && /\/labels$|\/dependencies\/blocked_by$|\/sub_issues$/.test(c.path)));
  const expectNot = fake.calls.filter((c) => c.method === 'POST' && (CREATE.test(c.path) || /\/comments$/.test(c.path)));

  assert.ok(expectIdempotent.some((c) => c.method === 'CLI'), 'repo view was called');
  for (const kind of [/\/labels$/, /\/dependencies\/blocked_by$/, /\/sub_issues$/]) {
    assert.ok(expectIdempotent.some((c) => c.method === 'POST' && kind.test(c.path)), String(kind));
  }
  assert.ok(expectIdempotent.some((c) => c.method === 'DELETE'));
  assert.equal(expectIdempotent.length + expectNot.length, fake.calls.length, 'every call is categorised');
  for (const c of expectIdempotent) assert.ok(idempotent(c), `${c.method} ${c.path} should be idempotent`);
  assert.equal(expectNot.length, 3);
  for (const c of expectNot) assert.ok(!idempotent(c), `${c.method} ${c.path} must not be idempotent`);
});

// ---------------------------------------------------------------- AC4

test('AC4 createChild: create POST succeeds but drops, finds the unlinked issue, links it once', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'after', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', 'Step', 'body');
  assert.equal(fake.count('POST', CREATE), 1);
  assert.equal(fake.state.issues.length, 1);
  assert.equal(t.number, 10);
  assert.equal(t.title, 'Step');
  assert.equal(fake.count('POST', LINK), 1);
  assert.deepEqual(fake.state.subIssues.get(2), [10]);
});

test('AC4 createChild: lookup finds nothing, so the create POST is sent again (2 POSTs, 1 issue)', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'before', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', 'Step', 'body');
  assert.equal(fake.count('POST', CREATE), 2);
  assert.equal(fake.state.issues.length, 1);
  assert.equal(t.number, 10);
  assert.equal(fake.count('POST', LINK), 1);
});

test('AC4 createChild: connect and other errors from the create POST are rethrown with no lookup', async () => {
  for (const error of [connectError, otherError]) {
    const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'before', error }] });
    await assert.rejects(() => tracker(fake).createChild('2', 'Step', 'body'), (e) => e.stderr === error().stderr);
    assert.equal(fake.count('POST', CREATE), 1);
    assert.equal(fake.count('GET', /./), 0);
  }
});

test('AC4 createChild: an old issue with the same title is not reused', async () => {
  const old = {
    number: 5, id: 5005, title: 'Step', labels: [{ name: 'factory' }], state: 'closed',
    created_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
  };
  const pr = { number: 6, id: 6006, title: 'Step', labels: [{ name: 'factory' }], state: 'open', pull_request: {}, created_at: new Date().toISOString() };
  const fake = fakeGitHub({ issues: [old, pr], faults: [{ method: 'POST', path: CREATE, mode: 'before', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', ' Step ', 'body');
  assert.equal(fake.count('POST', CREATE), 2);
  assert.equal(t.number, 10);
});

test('AC4 createChild: title must match exactly', async () => {
  const near = { number: 5, id: 5005, title: 'Step 2', labels: [{ name: 'factory' }], state: 'open', created_at: new Date().toISOString() };
  const fake = fakeGitHub({ issues: [near], faults: [{ method: 'POST', path: CREATE, mode: 'before', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', 'Step', 'body');
  assert.equal(t.number, 10);
  assert.equal(fake.count('POST', CREATE), 2);
});

test('AC4 createChild: gives up after 3 create POSTs when every attempt drops before reaching GitHub', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'before', error: ambiguousError, times: 10 }] });
  const sleeps = [];
  await assert.rejects(
    () => tracker(fake, { sleep: async (ms) => { sleeps.push(ms); } }).createChild('2', 'Step', 'body'),
    /forcibly closed/,
  );
  assert.equal(fake.count('POST', CREATE), 3);
  assert.equal(fake.count('GET', /^issues\?/), 3, 'one lookup after every failed POST, including the last');
  assert.equal(sleeps.length, 2);
  assert.equal(fake.state.issues.length, 0);
});

test('AC4 create: create POST succeeds but drops, no duplicate issue', async () => {
  for (const [kind, label] of [['feature', 'factory'], ['epic', 'factory:epic'], ['self', 'factory:self']]) {
    const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'after', error: ambiguousError }] });
    const t = await tracker(fake).create('Title', 'Body', kind);
    assert.equal(fake.count('POST', CREATE), 1, kind);
    assert.equal(fake.state.issues.length, 1, kind);
    assert.equal(t.number, 10, kind);
    const lookup = fake.calls.find((c) => c.method === 'GET' && c.path.startsWith('issues?'));
    assert.ok(lookup.path.includes(`labels=${encodeURIComponent(label)}`), kind);
    assert.ok(/state=all/.test(lookup.path) && /sort=created/.test(lookup.path) && /direction=desc/.test(lookup.path));
    assert.equal(fake.count('GET', /sub_issues/), 0, 'create() has no parent to check');
  }
});

test('AC4 create: lookup finds nothing, so the POST is sent again; connect error is rethrown', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'before', error: ambiguousError }] });
  const t = await tracker(fake).create('Title', 'Body', 'epic');
  assert.equal(fake.count('POST', CREATE), 2);
  assert.equal(t.number, 10);

  const failing = fakeGitHub({ faults: [{ method: 'POST', path: CREATE, mode: 'before', error: connectError }] });
  await assert.rejects(() => tracker(failing).create('Title', 'Body'), /connection refused/);
  assert.equal(failing.count('POST', CREATE), 1);
  assert.equal(failing.count('GET', /./), 0);
});

// ---------------------------------------------------------------- AC5

test('AC5 link: ambiguous link failure but the child is attached, so no further link POST', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: LINK, mode: 'after', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', 'Step', 'body');
  assert.equal(t.number, 10);
  assert.equal(fake.count('POST', LINK), 1);
  assert.equal(fake.count('GET', LINK), 1);
  assert.equal(fake.count('POST', CREATE), 1);
  assert.deepEqual(fake.state.subIssues.get(2), [10]);
});

test('AC5 link: not attached after one ambiguous failure, link POST is retried and succeeds', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: LINK, mode: 'before', error: ambiguousError }] });
  const t = await tracker(fake).createChild('2', 'Step', 'body');
  assert.equal(t.number, 10);
  assert.equal(fake.count('POST', LINK), 2);
  assert.equal(fake.count('POST', CREATE), 1);
  assert.deepEqual(fake.state.subIssues.get(2), [10]);
});

test('AC5 link: never attached, error names both numbers and no second issue is created', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: LINK, mode: 'before', error: ambiguousError, times: 10 }] });
  await assert.rejects(
    () => tracker(fake).createChild('2', 'Step', 'body'),
    (e) => /^created #10 but could not attach it to #2: .*forcibly closed/.test(e.message),
  );
  assert.equal(fake.count('POST', CREATE), 1);
  assert.equal(fake.state.issues.length, 1);
});

test('AC5 link: an other error is not re-sent, but still names both numbers', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: LINK, mode: 'before', error: otherError, times: 10 }] });
  await assert.rejects(() => tracker(fake).createChild('2', 'Step', 'body'), /created #10 but could not attach it to #2: HTTP 422/);
  assert.equal(fake.count('POST', LINK), 1);
});

// ---------------------------------------------------------------- AC6

const COMMENTS = /^issues\/7\/comments$/;

test('AC6 comment: POST stored then dropped, found by lookup, exactly 1 POST', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: COMMENTS, mode: 'after', error: ambiguousError }] });
  await tracker(fake).comment('7', 'hello');
  assert.equal(fake.count('POST', COMMENTS), 1);
  assert.deepEqual(fake.state.comments.get(7).map((c) => c.body), [`${PREFIX}hello`]);
  const lookup = fake.calls.find((c) => c.method === 'GET' && /^issues\/7\/comments\?/.test(c.path));
  assert.match(lookup.path, /since=[^&]+/);
  assert.match(lookup.path, /per_page=100/);
  assert.equal(lookup.opts?.idempotent, true);
});

test('AC6 start: comment POST stored then dropped, exactly 1 comment', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: COMMENTS, mode: 'after', error: ambiguousError }] });
  await tracker(fake).start('7');
  assert.equal(fake.count('POST', COMMENTS), 1);
  assert.equal(fake.state.comments.get(7).length, 1);
});

test('AC6 comment: latest factory comment differs, so exactly 1 more POST', async () => {
  const human = { id: 2, body: 'thanks', user: { login: 'me' } };
  const seeds = {
    none: [],
    different: [{ id: 1, body: `${PREFIX}hello`, user: { login: 'bot' } }, { id: 2, body: `${PREFIX}something else` }, human],
  };
  for (const [name, existing] of Object.entries(seeds)) {
    const fake = fakeGitHub({ comments: { 7: existing }, faults: [{ method: 'POST', path: COMMENTS, mode: 'before', error: ambiguousError }] });
    await tracker(fake).comment('7', 'hello');
    assert.equal(fake.count('POST', COMMENTS), 2, name);
    assert.equal(fake.state.comments.get(7).at(-1).body, `${PREFIX}hello`, name);
  }
});

test('AC6 comment: a later human comment does not hide the stored factory comment', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: COMMENTS, mode: 'after', error: ambiguousError }] });
  const run = async (args, opts) => {
    const out = await fake.run(args, opts).catch((err) => {
      fake.state.comments.set(7, [...fake.state.comments.get(7), { id: 99, body: 'human reply', user: { login: 'me' } }]);
      throw err;
    });
    return out;
  };
  await createTracker({ run, repo: 'o/r', sleep: noSleep }).comment('7', 'hello');
  assert.equal(fake.count('POST', COMMENTS), 1);
});

test('AC6 comment: every attempt fails ambiguously, throws after at most 3 POSTs', async () => {
  const fake = fakeGitHub({ faults: [{ method: 'POST', path: COMMENTS, mode: 'before', error: ambiguousError, times: 10 }] });
  await assert.rejects(() => tracker(fake).comment('7', 'hello'), /forcibly closed/);
  assert.equal(fake.count('POST', COMMENTS), 3);
  assert.equal(fake.state.comments.get(7), undefined);
});

test('AC6 comment: connect and other errors are rethrown with no lookup', async () => {
  for (const error of [connectError, otherError]) {
    const fake = fakeGitHub({ faults: [{ method: 'POST', path: COMMENTS, mode: 'before', error }] });
    await assert.rejects(() => tracker(fake).comment('7', 'hello'), (e) => e.stderr === error().stderr);
    assert.equal(fake.count('POST', COMMENTS), 1);
    assert.equal(fake.count('GET', /./), 0);
  }
});
