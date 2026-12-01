import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../src/server.js';

let server;
let base;

before(async () => {
  server = createApp();
  // IPv6 loopback by default (IPv4 loopback is blocked on some VPS sandboxes); override with TEST_HOST.
  const host = process.env.TEST_HOST ?? '::1';
  await new Promise((resolve) => server.listen(0, host, resolve));
  base = `http://${host.includes(':') ? `[${host}]` : host}:${server.address().port}`;
});

after(() => new Promise((resolve) => {
  server.close(resolve);
  server.closeAllConnections(); // fetch keeps sockets alive; drop them so close() resolves
}));

test('POST then GET /api/notes round-trips a note', async () => {
  const created = await fetch(`${base}/api/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: 'hello' }),
  });
  assert.equal(created.status, 201);
  const { notes } = await (await fetch(`${base}/api/notes`)).json();
  assert.equal(notes[0].text, 'hello');
});

test('POST rejects invalid JSON and empty text with 400', async () => {
  const bad = await fetch(`${base}/api/notes`, { method: 'POST', body: '{nope' });
  assert.equal(bad.status, 400);
  const empty = await fetch(`${base}/api/notes`, { method: 'POST', body: JSON.stringify({ text: '' }) });
  assert.equal(empty.status, 400);
});

test('GET / serves the HTML page', async () => {
  const res = await fetch(`${base}/`);
  assert.equal(res.status, 200);
  assert.match(await res.text(), /<h1>Notes<\/h1>/);
});

test('unknown routes return 404 JSON', async () => {
  const res = await fetch(`${base}/nope`);
  assert.equal(res.status, 404);
});
