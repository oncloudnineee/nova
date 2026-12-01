#!/usr/bin/env node
// Nova server: static files + a small JSON API. Zero framework, Node built-ins only.
import http from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import * as db from './lib/db.mjs';
import { runTool, SERVER_TOOLS } from './lib/tools.mjs';
import { detectProviders, listModels, proxyChat } from './lib/llm.mjs';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.NOVA_PORT || 7777);
const HOST = process.env.NOVA_HOST || '127.0.0.1';
const PUBLIC = path.join(ROOT, 'public');
const WEBLLM_VERSION = JSON.parse(await readFile(path.join(ROOT, 'node_modules/@mlc-ai/web-llm/package.json'), 'utf8')).version;

db.openDb(process.env.NOVA_DATA || path.join(ROOT, 'data'));

// Versioned vendor paths can be cached forever.
const VENDOR = {
  [`/vendor/web-llm-${WEBLLM_VERSION}.js`]: path.join(ROOT, 'node_modules/@mlc-ai/web-llm/lib/index.js'),
  '/fonts/inter.woff2': path.join(ROOT, 'node_modules/@fontsource-variable/inter/files/inter-latin-wght-normal.woff2'),
  '/fonts/instrument-serif.woff2': path.join(ROOT, 'node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-normal.woff2'),
  '/fonts/instrument-serif-italic.woff2': path.join(ROOT, 'node_modules/@fontsource/instrument-serif/files/instrument-serif-latin-400-italic.woff2'),
  '/fonts/jetbrains-mono.woff2': path.join(ROOT, 'node_modules/@fontsource-variable/jetbrains-mono/files/jetbrains-mono-latin-wght-normal.woff2'),
};

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml',
  '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.webmanifest': 'application/manifest+json', '.txt': 'text/plain; charset=utf-8',
};

const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'cross-origin-opener-policy': 'same-origin',
  'permissions-policy': 'camera=(), geolocation=(), microphone=(self)',
  'content-security-policy': [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval'",
    "worker-src 'self' blob:",
    "style-src 'self'",
    "style-src-attr 'unsafe-inline'", // only style="" attributes (progress widths); <style> tags stay blocked
    "font-src 'self'",
    "img-src 'self' data: blob:",
    // Model weights + wasm come from Hugging Face / GitHub; everything else goes through this server.
    "connect-src 'self' https:",
    "frame-ancestors 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; '),
};

// In-memory file cache with ETags. On localhost the cost is disk + hashing, not bandwidth.
const fileCache = new Map();
async function loadFile(file) {
  const s = await stat(file);
  const hit = fileCache.get(file);
  if (hit && hit.mtime === s.mtimeMs) return hit;
  const body = await readFile(file);
  const entry = { body, mtime: s.mtimeMs, etag: `"${createHash('sha1').update(body).digest('base64url').slice(0, 16)}"` };
  fileCache.set(file, entry);
  return entry;
}

async function serveStatic(req, res, pathname) {
  let file = VENDOR[pathname];
  const immutable = !!file;
  if (!file) {
    const rel = pathname === '/' ? '/index.html' : pathname;
    file = path.normalize(path.join(PUBLIC, decodeURIComponent(rel)));
    if (!file.startsWith(PUBLIC + path.sep)) return send(res, 403, { error: 'Forbidden' });
  }
  let entry;
  try { entry = await loadFile(file); } catch {
    // SPA fallback for deep links like /c/<id>
    if (!path.extname(pathname)) return serveStatic(req, res, '/');
    return send(res, 404, { error: 'Not found' });
  }
  const headers = {
    ...SECURITY_HEADERS,
    'content-type': MIME[path.extname(file)] ?? 'application/octet-stream',
    etag: entry.etag,
    'cache-control': immutable ? 'public, max-age=31536000, immutable' : 'no-cache',
  };
  if (req.headers['if-none-match'] === entry.etag) { res.writeHead(304, headers); return res.end(); }
  res.writeHead(200, { ...headers, 'content-length': entry.body.length });
  res.end(req.method === 'HEAD' ? undefined : entry.body);
}

function send(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...SECURITY_HEADERS });
  res.end(body);
}

async function readJson(req, limit = 1_000_000) {
  let size = 0;
  const chunks = [];
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request body too large'), { status: 413 });
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
}

// Only answer requests addressed to us (blocks DNS rebinding) and only accept writes
// from our own page (custom header => cross-site pages can't send it without CORS, which we never grant).
const ALLOWED_HOSTS = new Set([`127.0.0.1:${PORT}`, `localhost:${PORT}`, `[::1]:${PORT}`]);
function guard(req, isApi) {
  if (HOST === '127.0.0.1' && !ALLOWED_HOSTS.has(req.headers.host ?? '')) return 'Unexpected Host header';
  if (!isApi) return null;
  const origin = req.headers.origin;
  if (origin && !ALLOWED_HOSTS.has(origin.replace(/^https?:\/\//, ''))) return 'Cross-origin request refused';
  if (req.method !== 'GET' && req.headers['x-nova'] !== '1') return 'Missing x-nova header';
  return null;
}

const routes = [];
const route = (method, pattern, handler) => routes.push({ method, re: new RegExp(`^${pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), handler });

route('GET', '/api/health', () => ({ ok: true, name: 'Nova', webllm: WEBLLM_VERSION, node: process.version, tools: Object.keys(SERVER_TOOLS) }));

route('GET', '/api/conversations', () => db.listConversations());
route('POST', '/api/conversations', async (req) => db.createConversation((await readJson(req)).title));
route('GET', '/api/conversations/:id', (req, p) => db.getConversation(p.id) ?? Promise.reject(Object.assign(new Error('Conversation not found'), { status: 404 })));
route('PATCH', '/api/conversations/:id', async (req, p) => ({ ok: db.renameConversation(p.id, (await readJson(req)).title ?? '') }));
route('DELETE', '/api/conversations/:id', (req, p) => ({ ok: db.deleteConversation(p.id) }));
route('POST', '/api/conversations/:id/messages', async (req, p) => {
  if (!db.getConversation(p.id)) throw Object.assign(new Error('Conversation not found'), { status: 404 });
  return db.addMessage(p.id, await readJson(req, 4_000_000));
});
route('DELETE', '/api/conversations/:id/messages/:mid', (req, p) => ({ deleted: db.deleteMessagesFrom(p.id, Number(p.mid)) }));

route('GET', '/api/memories', () => db.listMemories());
route('GET', '/api/memories/context', (req, p, url) => db.memoryContext(url.searchParams.get('q') ?? ''));
route('POST', '/api/memories', async (req) => db.addMemory((await readJson(req)).text));
route('DELETE', '/api/memories/:id', (req, p) => ({ ok: db.deleteMemory(p.id) }));

route('POST', '/api/tools/:name', async (req, p) => {
  const started = performance.now();
  const { args } = await readJson(req);
  try {
    const out = await runTool(p.name, args);
    return { ok: true, ...out, ms: Math.round(performance.now() - started) };
  } catch (e) {
    return { ok: false, error: e.message, ms: Math.round(performance.now() - started) };
  }
});

route('GET', '/api/llm/detect', () => detectProviders());
route('POST', '/api/llm/models', async (req) => listModels(await readJson(req)));

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const isApi = url.pathname.startsWith('/api/');
  const blocked = guard(req, isApi);
  if (blocked) return send(res, 403, { error: blocked });

  try {
    if (isApi && url.pathname === '/api/llm/chat' && req.method === 'POST') {
      return await proxyChat(req, res, await readJson(req, 8_000_000));
    }
    if (isApi) {
      for (const r of routes) {
        const m = r.method === req.method && url.pathname.match(r.re);
        if (m) return send(res, 200, await r.handler(req, m.groups ?? {}, url));
      }
      return send(res, 404, { error: `No route for ${req.method} ${url.pathname}` });
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, { error: 'Method not allowed' });
    return await serveStatic(req, res, url.pathname);
  } catch (e) {
    if (!res.headersSent) send(res, e.status ?? 500, { error: e.message });
    else res.end();
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.error(`\n  Port ${PORT} is busy. Nova may already be running at http://localhost:${PORT}\n  Or start on another port:  NOVA_PORT=7788 npm start\n`);
    process.exit(1);
  }
  throw e;
});

server.listen(PORT, HOST, () => {
  const url = `http://localhost:${PORT}`;
  console.log(`\n  \x1b[36m◉ Nova\x1b[0m is running → \x1b[1m${url}\x1b[0m\n  Data: ${path.join(ROOT, 'data')}   ·   Ctrl+C to stop\n`);
  if (process.argv.includes('--open')) {
    const cmd = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true }).unref();
  }
});
