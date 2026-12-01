import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createNotesStore, ValidationError } from './notes.js';

const PUBLIC_DIR = fileURLToPath(new URL('../public/', import.meta.url));
const MAX_BODY_BYTES = 10_000;
const NOTE_PATH = /^\/api\/notes\/([^/]+)$/;

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

async function readJsonBody(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new ValidationError('Request body too large.');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    throw new ValidationError('Request body must be valid JSON.');
  }
}

function parseNoteId(raw) {
  const id = Number(raw);
  if (!Number.isInteger(id) || id <= 0) {
    throw new ValidationError('Note id must be a positive integer.');
  }
  return id;
}

export function createApp(store = createNotesStore()) {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    try {
      if (url.pathname === '/api/notes' && req.method === 'GET') {
        return sendJson(res, 200, { notes: store.list() });
      }
      if (url.pathname === '/api/notes' && req.method === 'POST') {
        const body = await readJsonBody(req);
        return sendJson(res, 201, { note: store.add(body.text) });
      }
      const noteMatch = url.pathname.match(NOTE_PATH);
      if (noteMatch && req.method === 'DELETE') {
        const id = parseNoteId(noteMatch[1]);
        if (!store.remove(id)) {
          return sendJson(res, 404, { error: `Note ${id} not found. It may already be deleted; refresh the list.` });
        }
        res.writeHead(204);
        return res.end();
      }
      if (url.pathname === '/' && req.method === 'GET') {
        const html = await readFile(`${PUBLIC_DIR}index.html`);
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        return res.end(html);
      }
      return sendJson(res, 404, { error: 'Not found.' });
    } catch (err) {
      if (err instanceof ValidationError) return sendJson(res, 400, { error: err.message });
      console.error(err);
      return sendJson(res, 500, { error: 'Internal server error.' });
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const host = process.env.HOST ?? '::1';
  createApp().listen(port, host, () => {
    console.log(`Notes app on http://${host.includes(':') ? `[${host}]` : host}:${port}`);
  });
}
