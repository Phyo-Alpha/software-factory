import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDashboardServer } from '../factory/serve.mjs';

const WINDOW = 262144;
const SINCE_ERROR = '{"error":"since must be a non-negative integer byte offset"}';
const JS_TYPE = 'text/javascript; charset=utf-8';
const JSON_TYPE = 'application/json; charset=utf-8';
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x10, 0x80]);

const bytes = (text) => Buffer.byteLength(text);
const jsonl = (objects) => objects.map((o) => `${JSON.stringify(o)}\n`).join('');

/** Writes files (relative path → content; a trailing `/` makes a directory) into a fresh temp root. */
async function makeRoot(files = {}) {
  const root = await mkdtemp(join(tmpdir(), 'factory-world-'));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, ...rel.split('/').filter(Boolean));
    if (rel.endsWith('/')) {
      await mkdir(full, { recursive: true });
    } else {
      await mkdir(join(full, '..'), { recursive: true });
      await writeFile(full, content);
    }
  }
  return root;
}

async function startServer(root) {
  const server = createDashboardServer({ root });
  await new Promise((resolve) => server.listen(0, '::1', resolve));
  const base = `http://[::1]:${server.address().port}`;
  return { base, close: () => new Promise((resolve) => server.close(resolve)) };
}

/** Starts a server on a temp root holding `activity.jsonl` (omitted when content is undefined). */
async function withActivity(content, fn) {
  const root = await makeRoot(content === undefined ? {} : { 'activity.jsonl': content });
  const { base, close } = await startServer(root);
  try {
    await fn({ root, getActivity: (query = '') => fetch(`${base}/api/activity${query}`) });
  } finally {
    await close();
  }
}

// ---------- AC1, AC2, AC7: static world routes and closed doors ----------

describe('world module and art routes', () => {
  let base;
  let close;
  const MODEL_SRC = 'export const model = 1;\n';

  before(async () => {
    const root = await makeRoot({
      'world/model.mjs': MODEL_SRC,
      'world/sub/x.mjs': 'export {};\n',
      'world/dir.mjs/': '',
      'world/art/hero_1-a.png': PNG_BYTES,
      'world/art/NOTICE.md': '# Art notice\n',
      'world/art/dir.png/': '',
      'serve.mjs': '// server\n',
      'epic.mjs': '// epic\n',
      'tracker/index.mjs': '// tracker\n',
      'hooks/activity.mjs': '// hook\n',
      'dashboard-epics.mjs': 'export const epics = 1;\n',
      'hero.png': PNG_BYTES,
      'activity.jsonl': jsonl([{ ts: 'a' }]),
      'activity.jsonl.1': jsonl([{ ts: 'b' }]),
    });
    ({ base, close } = await startServer(root));
  });
  after(() => close());

  test('AC1 serves an allowlisted world module as JavaScript', async () => {
    const res = await fetch(`${base}/world/model.mjs`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), JS_TYPE);
    assert.equal(await res.text(), MODEL_SRC);
  });

  test('AC1 every other script path returns 404', async () => {
    const paths = [
      '/epic.mjs',
      '/serve.mjs',
      '/tracker/index.mjs',
      '/world/../serve.mjs',
      '/world/%2e%2e/serve.mjs',
      '/world/sub/x.mjs',
      '/hooks/activity.mjs',
      '/world/Model.mjs',
      `/world/${'a'.repeat(41)}.mjs`,
      '/world/missing.mjs',
      '/world/dir.mjs',
    ];
    for (const p of paths) {
      assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    }
  });

  test('AC1 a 40-character module name matches the allowlist (404 only because it is missing)', async () => {
    const res = await fetch(`${base}/world/${'a'.repeat(40)}.mjs`);
    assert.equal(res.status, 404);
  });

  test('AC1 /dashboard-epics.mjs is still served', async () => {
    const res = await fetch(`${base}/dashboard-epics.mjs`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), JS_TYPE);
  });

  test('AC2 serves allowlisted art as exact PNG bytes', async () => {
    const res = await fetch(`${base}/world/art/hero_1-a.png`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'image/png');
    assert.deepEqual(Buffer.from(await res.arrayBuffer()), PNG_BYTES);
  });

  test('AC2 NOTICE.md comes through the existing static route', async () => {
    const res = await fetch(`${base}/world/art/NOTICE.md`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'text/markdown; charset=utf-8');
  });

  test('AC2 non-allowlisted or missing art returns 404', async () => {
    const paths = [
      '/world/art/Bad.png',
      '/world/art/a.b.png',
      `/world/art/${'a'.repeat(61)}.png`,
      '/world/art/sub/x.png',
      '/world/art/missing.png',
      '/world/art/dir.png',
      '/hero.png',
    ];
    for (const p of paths) {
      assert.equal((await fetch(`${base}${p}`)).status, 404, p);
    }
  });

  test('AC7 the raw activity logs are never served', async () => {
    assert.equal((await fetch(`${base}/activity.jsonl`)).status, 404);
    assert.equal((await fetch(`${base}/activity.jsonl.1`)).status, 404);
  });

  test('AC7 non-GET methods on the new routes return 405', async () => {
    for (const p of ['/api/activity', '/world/model.mjs', '/world/art/hero_1-a.png']) {
      assert.equal((await fetch(`${base}${p}`, { method: 'POST', body: 'x' })).status, 405, p);
    }
  });
});

// ---------- AC3: activity lines ----------

describe('GET /api/activity lines', () => {
  test('AC3 returns object lines in order, skips bad lines and leaves a partial trailing line', async () => {
    const complete = [
      '{"ts":"t1","event":"start"}\n',
      'not json\n',
      '42\n',
      '[1]\n',
      '"s"\n',
      'null\n',
      '\n',
      '{"ts":"t2","target":"héllo 日本 🚀"}\n',
      '{"ts":"t3"}\r\n',
    ].join('');
    const partial = '{"ts":"t4"}';
    await withActivity(complete + partial, async ({ root, getActivity }) => {
      const res = await getActivity('?since=0');
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), JSON_TYPE);
      const body = await res.json();
      assert.deepEqual(body, {
        lines: [{ ts: 't1', event: 'start' }, { ts: 't2', target: 'héllo 日本 🚀' }, { ts: 't3' }],
        next: bytes(complete),
        present: true,
        reset: false,
      });
      assert.notEqual(bytes(complete), complete.length, 'fixture must contain multi-byte UTF-8');

      await appendFile(join(root, 'activity.jsonl'), '\n');
      const follow = await (await getActivity(`?since=${body.next}`)).json();
      assert.deepEqual(follow, {
        lines: [{ ts: 't4' }],
        next: bytes(complete + partial) + 1,
        present: true,
        reset: false,
      });
    });
  });

  test('AC3 a since pointing mid-line skips and consumes the fragment', async () => {
    const content = jsonl([{ ts: 'é-first' }, { ts: 'second' }]);
    await withActivity(content, async ({ getActivity }) => {
      const body = await (await getActivity('?since=9')).json();
      assert.deepEqual(body, { lines: [{ ts: 'second' }], next: bytes(content), present: true, reset: false });
    });
  });
});

// ---------- AC4: line shaping and count cap ----------

describe('GET /api/activity shaping', () => {
  test('AC4 keeps only allowlisted primitive keys and caps strings at 200 characters', async () => {
    const line = '{"ts":"2026","agent_type":"builder","agent_id":"b1","event":"tool","tool":"Bash",'
      + `"target":"${'x'.repeat(300)}","ok":true,"model":null,"usd":0.25,"tokens":{"in":1},`
      + '"prompt":"secret","__proto__":{"polluted":true},"extra":1}\n';
    await withActivity(line, async ({ getActivity }) => {
      const { lines } = await (await getActivity()).json();
      assert.equal(lines.length, 1);
      assert.deepEqual(lines[0], {
        ts: '2026',
        agent_type: 'builder',
        agent_id: 'b1',
        event: 'tool',
        tool: 'Bash',
        target: 'x'.repeat(200),
        ok: true,
        model: null,
        usd: 0.25,
      });
      assert.equal(Object.hasOwn(lines[0], '__proto__'), false);
      assert.equal(Object.hasOwn(lines[0], 'prompt'), false);
    });
  });

  test('AC4 caps a response at 200 objects and resumes from next', async () => {
    const objects = Array.from({ length: 250 }, (_, i) => ({ ts: `t${i}` }));
    const content = jsonl(objects);
    await withActivity(content, async ({ getActivity }) => {
      const first = await (await getActivity('?since=0')).json();
      assert.equal(first.lines.length, 200);
      assert.equal(first.next, bytes(jsonl(objects.slice(0, 200))));
      assert.deepEqual(first.lines.at(-1), { ts: 't199' });

      const second = await (await getActivity(`?since=${first.next}`)).json();
      assert.deepEqual(second.lines, objects.slice(200));
      assert.equal(second.next, bytes(content));
    });
  });
});

// ---------- AC5: since handling ----------

describe('GET /api/activity since', () => {
  test('AC5 invalid since values return a 400 JSON error', async () => {
    await withActivity(jsonl([{ ts: 'a' }]), async ({ getActivity }) => {
      for (const raw of ['-1', '1.5', 'abc', '1e3', ' 1', '', '9007199254740992']) {
        const res = await getActivity(`?since=${encodeURIComponent(raw)}`);
        assert.equal(res.status, 400, JSON.stringify(raw));
        assert.equal(res.headers.get('content-type'), JSON_TYPE);
        assert.equal(await res.text(), SINCE_ERROR);
      }
    });
  });

  test('AC5 a missing since behaves as 0', async () => {
    const content = jsonl([{ ts: 'a' }, { ts: 'b' }]);
    await withActivity(content, async ({ getActivity }) => {
      assert.deepEqual(await (await getActivity()).json(), await (await getActivity('?since=0')).json());
      assert.deepEqual((await (await getActivity()).json()).lines, [{ ts: 'a' }, { ts: 'b' }]);
    });
  });

  test('AC5 a missing activity.jsonl reports present: false', async () => {
    await withActivity(undefined, async ({ getActivity }) => {
      for (const query of ['', '?since=0', '?since=123']) {
        const res = await getActivity(query);
        assert.equal(res.status, 200);
        assert.equal(await res.text(), '{"lines":[],"next":0,"present":false,"reset":false}');
      }
    });
  });

  test('AC5 a directory named activity.jsonl reports present: false', async () => {
    const root = await makeRoot({ 'activity.jsonl/': '' });
    const { base, close } = await startServer(root);
    try {
      const res = await fetch(`${base}/api/activity`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { lines: [], next: 0, present: false, reset: false });
    } finally {
      await close();
    }
  });

  test('AC5 since beyond the file size resets to 0', async () => {
    const content = jsonl([{ ts: 'a' }]);
    await withActivity(content, async ({ getActivity }) => {
      const body = await (await getActivity(`?since=${bytes(content) + 1}`)).json();
      assert.deepEqual(body, { lines: [{ ts: 'a' }], next: bytes(content), present: true, reset: true });
    });
  });

  test('AC5 since equal to the file size returns no lines', async () => {
    const content = jsonl([{ ts: 'a' }]);
    await withActivity(content, async ({ getActivity }) => {
      const body = await (await getActivity(`?since=${bytes(content)}`)).json();
      assert.deepEqual(body, { lines: [], next: bytes(content), present: true, reset: false });
    });
  });

  test('AC5 a zero-byte file is present with no lines', async () => {
    await withActivity('', async ({ getActivity }) => {
      assert.deepEqual(await (await getActivity()).json(), { lines: [], next: 0, present: true, reset: false });
    });
  });
});

// ---------- AC6: read bound ----------

describe('GET /api/activity read bound', () => {
  test('AC6 reads at most 256 KB from a file larger than 1 MB', async () => {
    // ~2 KB lines: about 130 fit in one window, so the byte bound (not the 200-line cap) binds.
    const big = Array.from({ length: 600 }, (_, i) => `{"ts":"${String(i).padStart(4, '0')}${'x'.repeat(2000)}"}\n`).join('');
    assert.ok(bytes(big) > 1024 * 1024);
    await withActivity(big, async ({ getActivity }) => {
      let since = 0;
      for (let round = 0; round < 3; round += 1) {
        const body = await (await getActivity(`?since=${since}`)).json();
        assert.ok(body.next > since, 'next advances');
        assert.ok(body.next - since <= WINDOW, `read ${body.next - since} bytes`);
        assert.ok(body.lines.length < 200, 'byte window, not count cap, limits the read');
        since = body.next;
      }
    });
  });

  test('AC6 short skippable lines consume exactly one window', async () => {
    const content = 'x\n'.repeat(600000) + jsonl([{ ts: 'end' }]);
    await withActivity(content, async ({ getActivity }) => {
      const body = await (await getActivity('?since=0')).json();
      assert.deepEqual(body, { lines: [], next: WINDOW, present: true, reset: false });
    });
  });

  test('AC6 an oversize line is discarded window by window so polling never stalls', async () => {
    const prefix = jsonl([{ ts: 'before' }]);
    const huge = `{"ts":"${'a'.repeat(300000)}"}\n`;
    const tail = jsonl([{ ts: 'after' }]);
    await withActivity(prefix + huge + tail, async ({ getActivity }) => {
      const since = bytes(prefix);
      const first = await (await getActivity(`?since=${since}`)).json();
      assert.deepEqual(first, { lines: [], next: since + WINDOW, present: true, reset: false });

      const second = await (await getActivity(`?since=${first.next}`)).json();
      assert.deepEqual(second, {
        lines: [{ ts: 'after' }],
        next: bytes(prefix + huge + tail),
        present: true,
        reset: false,
      });
    });
  });
});
