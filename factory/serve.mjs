// Zero-dependency, read-only server for the factory dashboard.
// Serves factory/ on loopback, lists a job's markdown files and an epic's plan.md.
import { createServer } from 'node:http';
import { open, readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FACTORY_PORT) || 8000;
const JOB_ID = /^[0-9]{3}-[a-z0-9-]{1,60}$/;
const EPIC_ID = /^[1-9][0-9]{0,8}$/;
const EPIC_ID_ERROR = '{"error":"epic must be a positive integer issue number, e.g. ?epic=8"}';
// Only this script and the allowlisted world modules/art below are served. `.mjs`
// and `.png` are deliberately not in TYPES, so the factory's other scripts
// (epic.mjs, serve.mjs, tracker/*, hooks/*) stay unreachable. The world patterns
// match the raw pathname and exclude `.`, `/`, `\` and `%`, so no traversal.
const EPICS_MODULE = '/dashboard-epics.mjs';
const WORLD_MODULE = /^\/world\/([a-z0-9-]{1,40})\.mjs$/;
const WORLD_ART = /^\/world\/art\/([a-z0-9_-]{1,60})\.png$/;
const JS_TYPE = 'text/javascript; charset=utf-8';
const PNG_TYPE = 'image/png';
const SINCE_ERROR = '{"error":"since must be a non-negative integer byte offset"}';
const ACTIVITY_WINDOW = 262144; // bytes read per /api/activity request
const ACTIVITY_MAX_LINES = 200;
const ACTIVITY_MAX_STRING = 200;
const ACTIVITY_KEYS = ['ts', 'agent_type', 'agent_id', 'event', 'tool', 'target', 'ok', 'model', 'usd', 'tokens'];
const ACTIVITY_ABSENT = '{"lines":[],"next":0,"present":false,"reset":false}';
const NEWLINE = 0x0a;
const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
};

function send(res, status, body, type = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(body);
}

async function listMarkdown(dir, prefix = '') {
  const entries = await readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) files.push(...await listMarkdown(path.join(dir, entry.name), rel));
    else if (entry.name.endsWith('.md')) files.push(rel);
  }
  return files.sort();
}

function resolveInside(root, urlPath) {
  const target = path.resolve(root, '.' + path.posix.normalize(urlPath));
  return target === root || target.startsWith(root + path.sep) ? target : null;
}

const isFile = (file) => stat(file).then((s) => s.isFile(), () => false);

/** Serves `file` with `type` if it is a regular file, else 404 (a directory never reaches readFile). */
async function sendFileIfPresent(res, file, type) {
  if (!(await isFile(file))) return send(res, 404, 'Not found');
  return send(res, 200, await readFile(file), type);
}

/** Parses `?since=`; null when invalid. A missing value means 0. */
function parseSince(raw) {
  if (raw === null) return 0;
  if (!/^[0-9]+$/.test(raw)) return null;
  const since = Number(raw);
  return Number.isSafeInteger(since) ? since : null;
}

/** Copies only allowlisted keys with primitive values; strings are capped. */
function shapeActivity(obj) {
  const out = {};
  for (const key of ACTIVITY_KEYS) {
    if (!Object.hasOwn(obj, key)) continue;
    const value = obj[key];
    if (typeof value === 'string') out[key] = value.slice(0, ACTIVITY_MAX_STRING);
    else if ((typeof value === 'number' && Number.isFinite(value)) || typeof value === 'boolean' || value === null) {
      out[key] = value;
    }
  }
  return out;
}

/** Parses one line of bytes; returns a plain object or null. */
function parseActivityLine(bytes) {
  const text = bytes.toString('utf8').replace(/\r$/, '');
  try {
    const value = JSON.parse(text);
    return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null;
  } catch {
    return null;
  }
}

/** Splits a byte window into shaped objects and the count of bytes consumed. */
function readActivityWindow(buf) {
  const lines = [];
  let consumed = 0;
  while (lines.length < ACTIVITY_MAX_LINES) {
    const newline = buf.indexOf(NEWLINE, consumed);
    if (newline === -1) break;
    const parsed = parseActivityLine(buf.subarray(consumed, newline));
    if (parsed) lines.push(shapeActivity(parsed));
    consumed = newline + 1;
  }
  // A full window with no newline at all is one oversize line: drop it so polling never stalls.
  if (buf.length === ACTIVITY_WINDOW && buf.indexOf(NEWLINE) === -1) consumed = buf.length;
  return { lines, consumed };
}

/** Bounded, filtered read of `<root>/activity.jsonl` from byte offset `since`. */
async function readActivity(file, since) {
  let fh;
  try {
    fh = await open(file, 'r');
  } catch (err) {
    if (err.code === 'ENOENT') return ACTIVITY_ABSENT;
    throw err;
  }
  try {
    const info = await fh.stat();
    if (!info.isFile()) return ACTIVITY_ABSENT;
    const reset = since > info.size;
    const start = reset ? 0 : since;
    const buf = Buffer.alloc(Math.min(ACTIVITY_WINDOW, info.size - start));
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await fh.read(buf, filled, buf.length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const { lines, consumed } = readActivityWindow(buf.subarray(0, filled));
    return JSON.stringify({ lines, next: start + consumed, present: true, reset });
  } finally {
    await fh.close();
  }
}

/**
 * Creates the dashboard server (not listening). GET only.
 * @param {{ root?: string }} [options] directory served as the factory root
 */
export function createDashboardServer({ root = ROOT } = {}) {
  const jobsDir = path.join(root, 'jobs');

  return createServer(async (req, res) => {
    if (req.method !== 'GET') return send(res, 405, 'Method not allowed');
    const url = new URL(req.url, 'http://localhost');

    try {
      if (url.pathname === '/') {
        return send(res, 200, await readFile(path.join(root, 'dashboard.html')), TYPES['.html']);
      }

      if (url.pathname === EPICS_MODULE) {
        return send(res, 200, await readFile(path.join(root, 'dashboard-epics.mjs')), 'text/javascript; charset=utf-8');
      }

      const worldModule = WORLD_MODULE.exec(url.pathname);
      if (worldModule) {
        return sendFileIfPresent(res, path.join(root, 'world', worldModule[1] + '.mjs'), JS_TYPE);
      }

      const worldArt = WORLD_ART.exec(url.pathname);
      if (worldArt) {
        return sendFileIfPresent(res, path.join(root, 'world', 'art', worldArt[1] + '.png'), PNG_TYPE);
      }

      if (url.pathname === '/api/activity') {
        const since = parseSince(url.searchParams.get('since'));
        if (since === null) return send(res, 400, SINCE_ERROR, TYPES['.json']);
        return send(res, 200, await readActivity(path.join(root, 'activity.jsonl'), since), TYPES['.json']);
      }

      if (url.pathname === '/api/files') {
        const job = url.searchParams.get('job') ?? '';
        if (!JOB_ID.test(job)) return send(res, 400, '{"error":"bad job id"}', TYPES['.json']);
        const files = await listMarkdown(path.join(jobsDir, job)).catch(() => []);
        return send(res, 200, JSON.stringify({ files }), TYPES['.json']);
      }

      if (url.pathname === '/api/epic-files') {
        const epic = url.searchParams.get('epic') ?? '';
        if (!EPIC_ID.test(epic)) return send(res, 400, EPIC_ID_ERROR, TYPES['.json']);
        const hasPlan = await isFile(path.join(root, 'epics', String(Number(epic)), 'plan.md'));
        return send(res, 200, JSON.stringify({ files: hasPlan ? ['plan.md'] : [] }), TYPES['.json']);
      }

      const file = resolveInside(root, decodeURIComponent(url.pathname));
      const type = file && TYPES[path.extname(file)];
      if (!type) return send(res, 404, 'Not found');
      if (!(await stat(file)).isFile()) return send(res, 404, 'Not found');
      return send(res, 200, await readFile(file), type);
    } catch (err) {
      if (err.code === 'ENOENT') return send(res, 404, 'Not found');
      console.error(err);
      return send(res, 500, 'Server error');
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const HOST = process.env.FACTORY_HOST ?? '::1';
  createDashboardServer().listen(PORT, HOST, () => {
    console.log(`Factory dashboard → http://${HOST.includes(':') ? `[${HOST}]` : HOST}:${PORT}`);
  });
}
