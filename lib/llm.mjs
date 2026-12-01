// OpenAI-compatible proxy: Ollama, LM Studio, llama.cpp server, vLLM, OpenAI, Groq, OpenRouter…
// The browser talks to this server, and this server talks to the provider, so no CORS setup is needed.
import { Readable } from 'node:stream';

const LOCAL_PROVIDERS = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1' },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1' },
  { id: 'llamacpp', name: 'llama.cpp server', baseUrl: 'http://127.0.0.1:8080/v1' },
];

function checkBase(baseUrl) {
  let u;
  try { u = new URL(String(baseUrl)); } catch { throw new Error('Base URL is not a valid URL'); }
  if (!['http:', 'https:'].includes(u.protocol)) throw new Error('Base URL must start with http:// or https://');
  return u.href.replace(/\/+$/, '');
}

const authHeaders = (apiKey) => (apiKey ? { authorization: `Bearer ${apiKey}` } : {});

export async function listModels({ baseUrl, apiKey }) {
  const base = checkBase(baseUrl);
  const r = await fetch(`${base}/models`, { headers: { ...authHeaders(apiKey) }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`${base}/models returned HTTP ${r.status}`);
  const j = await r.json();
  return (j.data ?? j.models ?? []).map((m) => m.id ?? m.name).filter(Boolean).sort();
}

export async function detectProviders() {
  const found = await Promise.all(LOCAL_PROVIDERS.map(async (p) => {
    try {
      const r = await fetch(`${p.baseUrl}/models`, { signal: AbortSignal.timeout(900) });
      if (!r.ok) return null;
      const j = await r.json();
      return { ...p, models: (j.data ?? []).map((m) => m.id).filter(Boolean) };
    } catch { return null; }
  }));
  return found.filter(Boolean);
}

// Streams the provider's SSE response straight through to the browser.
export async function proxyChat(req, res, { baseUrl, apiKey, body }) {
  const base = checkBase(baseUrl);
  const controller = new AbortController();
  res.on('close', () => controller.abort());
  let upstream;
  try {
    upstream = await fetch(`${base}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...authHeaders(apiKey) },
      body: JSON.stringify({ ...body, stream: true }),
      signal: controller.signal,
    });
  } catch (e) {
    res.writeHead(502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Couldn't reach ${base}: ${e.cause?.code ?? e.message}` }));
    return;
  }
  if (!upstream.ok || !upstream.body) {
    const text = await upstream.text().catch(() => '');
    let msg = text;
    try { msg = JSON.parse(text).error?.message ?? JSON.parse(text).error ?? text; } catch { /* keep text */ }
    res.writeHead(upstream.status || 502, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: `Provider returned HTTP ${upstream.status}: ${String(msg).slice(0, 400)}` }));
    return;
  }
  res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', connection: 'keep-alive' });
  Readable.fromWeb(upstream.body).on('error', () => res.end()).pipe(res);
}
