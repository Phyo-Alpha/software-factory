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

async function createNote(text) {
  const res = await fetch(`${base}/api/notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  return (await res.json()).note;
}

test('DELETE /api/notes/:id returns 204 with an empty body and removes the note', async () => {
  const note = await createNote('to delete');
  const res = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE' });
  assert.equal(res.status, 204);
  assert.equal(await res.text(), '');
  const { notes } = await (await fetch(`${base}/api/notes`)).json();
  assert.ok(!notes.some((n) => n.id === note.id));
});

test('DELETE /api/notes/:id returns 404 JSON naming the id for an unknown note', async () => {
  const res = await fetch(`${base}/api/notes/999999`, { method: 'DELETE' });
  assert.equal(res.status, 404);
  const { error } = await res.json();
  assert.match(error, /999999/);
  assert.match(error, /refresh/i);
});

test('deleting the same note twice returns 204 then 404', async () => {
  const note = await createNote('twice');
  const first = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE' });
  assert.equal(first.status, 204);
  await first.text();
  const second = await fetch(`${base}/api/notes/${note.id}`, { method: 'DELETE' });
  assert.equal(second.status, 404);
  assert.match((await second.json()).error, new RegExp(String(note.id)));
});

test('DELETE /api/notes/:id rejects malformed ids with 400 JSON', async () => {
  for (const id of ['abc', '0', '-1', '1.5']) {
    const res = await fetch(`${base}/api/notes/${id}`, { method: 'DELETE' });
    assert.equal(res.status, 400, `id ${id}`);
    const body = await res.text();
    const { error } = JSON.parse(body);
    assert.match(error, /positive integer/, `id ${id}`);
    assert.doesNotMatch(body, /\bat\s.+:\d+:\d+/, `id ${id} leaked a stack trace`);
  }
});

test('GET / serves a page script with a labelled Delete button per note', async () => {
  const html = await (await fetch(`${base}/`)).text();
  assert.match(html, /method: 'DELETE'/);
  assert.match(html, /fetch\('\/api\/notes\/' \+ /);
  assert.match(html, /Delete note: /);
  assert.match(html, /'Delete'/);
  assert.match(html, /type = 'button'|'type', 'button'/);
});
