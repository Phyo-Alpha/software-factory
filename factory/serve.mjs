// Zero-dependency, read-only server for the factory dashboard.
// Serves factory/ on loopback, lists a job's markdown files and an epic's plan.md.
import { createServer } from 'node:http';
import { readFile, readdir, stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.FACTORY_PORT) || 8000;
const JOB_ID = /^[0-9]{3}-[a-z0-9-]{1,60}$/;
const EPIC_ID = /^[1-9][0-9]{0,8}$/;
const EPIC_ID_ERROR = '{"error":"epic must be a positive integer issue number, e.g. ?epic=8"}';
// Only this one script is served. `.mjs` is deliberately not in TYPES, so the
// factory's other scripts (epic.mjs, serve.mjs, tracker/*) stay unreachable.
const EPICS_MODULE = '/dashboard-epics.mjs';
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
