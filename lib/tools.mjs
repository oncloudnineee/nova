// Server-side tools. Everything here uses Node built-ins (fetch, dns, os) only.
import os from 'node:os';
import dns from 'node:dns/promises';
import net from 'node:net';
import * as db from './db.mjs';

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/142.0 Safari/537.36';
const API_UA = 'Nova/1.0 (local personal assistant)';
const TIMEOUT = 12_000;

// ---------- helpers ----------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©', reg: '®', trade: '™' };
export function decodeEntities(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code < 0x110000 ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}
const stripTags = (s) => decodeEntities(s.replace(/<[^>]+>/g, '')).replace(/\s+/g, ' ').trim();

function clip(s, n) {
  return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s;
}

// Block requests to loopback / private / link-local ranges so a prompt-injected
// page can't make the assistant poke at your router or local services.
function isPrivateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  const v6 = ip.toLowerCase();
  if (v6.startsWith('::ffff:')) return isPrivateIp(v6.slice(7));
  return v6 === '::1' || v6 === '::' || v6.startsWith('fc') || v6.startsWith('fd') || v6.startsWith('fe80');
}

async function assertPublicUrl(raw) {
  let url;
  try { url = new URL(raw); } catch { throw new Error(`Not a valid URL: ${raw}`); }
  if (!['http:', 'https:'].includes(url.protocol)) throw new Error('Only http(s) URLs can be read');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIp(a.address))) throw new Error('That address is on a private network, so Nova will not fetch it');
  return url;
}

async function safeFetch(rawUrl, init = {}, hops = 5) {
  let url = await assertPublicUrl(rawUrl);
  for (let i = 0; i <= hops; i++) {
    const res = await fetch(url, { ...init, redirect: 'manual', signal: AbortSignal.timeout(TIMEOUT) });
    if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
      url = await assertPublicUrl(new URL(res.headers.get('location'), url).href);
      continue;
    }
    return { res, url };
  }
  throw new Error('Too many redirects');
}

async function readLimited(res, maxBytes = 2_500_000) {
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    chunks.push(value);
    if (total > maxBytes) { reader.cancel().catch(() => {}); break; }
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ---------- web_search ----------
function unwrapDdg(href) {
  try {
    const u = new URL(href, 'https://duckduckgo.com');
    const target = u.searchParams.get('uddg');
    return target ? decodeURIComponent(target) : u.href;
  } catch { return href; }
}

function parseDdgHtml(html) {
  const out = [];
  const blocks = html.split(/<div[^>]+class="[^"]*\bresult\b/).slice(1);
  for (const b of blocks) {
    if (/result--ad/.test(b.slice(0, 200))) continue;
    const a = b.match(/<a[^>]+class="[^"]*result__a[^"]*"[^>]+href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const snip = b.match(/class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div|td)>/);
    const url = unwrapDdg(decodeEntities(a[1]));
    if (/duckduckgo\.com\/y\.js/.test(url)) continue; // ad redirect
    out.push({ title: stripTags(a[2]), url, snippet: snip ? clip(stripTags(snip[1]), 300) : '' });
  }
  return out;
}

function parseDdgLite(html) {
  const out = [];
  const re = /<a[^>]+href="([^"]+)"[^>]+class=['"]result-link['"][^>]*>([\s\S]*?)<\/a>[\s\S]*?class=['"]result-snippet['"][^>]*>([\s\S]*?)<\/td>/g;
  let m;
  while ((m = re.exec(html))) out.push({ title: stripTags(m[2]), url: unwrapDdg(decodeEntities(m[1])), snippet: clip(stripTags(m[3]), 300) });
  return out;
}

async function wikiSearch(query, limit = 5) {
  const u = new URL('https://en.wikipedia.org/w/api.php');
  u.search = new URLSearchParams({ action: 'query', list: 'search', srsearch: query, srlimit: String(limit), format: 'json', origin: '*' });
  const r = await fetch(u, { headers: { 'user-agent': API_UA }, signal: AbortSignal.timeout(TIMEOUT) });
  const j = await r.json();
  return (j.query?.search ?? []).map((s) => ({
    title: s.title,
    url: `https://en.wikipedia.org/wiki/${encodeURIComponent(s.title.replace(/ /g, '_'))}`,
    snippet: clip(stripTags(s.snippet), 300),
  }));
}

async function webSearch({ query, max_results = 6 }) {
  const q = String(query ?? '').trim();
  if (!q) throw new Error('query is required');
  const n = Math.min(Math.max(Number(max_results) || 6, 1), 10);
  const attempts = [
    async () => {
      const r = await fetch('https://html.duckduckgo.com/html/', {
        method: 'POST',
        headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded', accept: 'text/html' },
        body: new URLSearchParams({ q, kl: 'wt-wt' }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      return parseDdgHtml(await r.text());
    },
    async () => {
      const r = await fetch('https://lite.duckduckgo.com/lite/', {
        method: 'POST',
        headers: { 'user-agent': UA, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ q }),
        signal: AbortSignal.timeout(TIMEOUT),
      });
      return parseDdgLite(await r.text());
    },
  ];
  for (const attempt of attempts) {
    try {
      const results = await attempt();
      if (results.length) return { data: { query: q, source: 'duckduckgo', results: results.slice(0, n) }, card: { type: 'sources', items: results.slice(0, n) } };
    } catch { /* try next */ }
  }
  const results = await wikiSearch(q, n);
  if (!results.length) throw new Error('No search results (the search provider may be rate-limiting; try again shortly)');
  return { data: { query: q, source: 'wikipedia', results }, card: { type: 'sources', items: results } };
}

// ---------- read_webpage ----------
function extractReadable(html) {
  const title = stripTags(html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] ?? '');
  const desc = decodeEntities(html.match(/<meta[^>]+name=["']description["'][^>]+content=["']([^"']*)/i)?.[1] ?? '');
  let body = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style|noscript|svg|template|iframe|form|button|select)[\s\S]*?<\/\1>/gi, ' ');
  const main = body.match(/<article[\s\S]*?<\/article>/i)?.[0] ?? body.match(/<main[\s\S]*?<\/main>/i)?.[0];
  if (main && main.length > 800) body = main;
  else body = body.replace(/<(nav|header|footer|aside)[\s\S]*?<\/\1>/gi, ' ');
  const text = decodeEntities(
    body
      .replace(/<\/(p|div|h[1-6]|li|tr|section|article|br|blockquote|pre)>/gi, '\n')
      .replace(/<br\s*\/?>/gi, '\n')
      .replace(/<li(?:\s[^>]*)?>/gi, '• ')
      .replace(/<[^>]+>/g, ' ')
  ).replace(/[ \t\f\v]+/g, ' ').replace(/\s*\n\s*/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
  return { title, description: desc, text };
}

async function readWebpage({ url, max_chars = 4000 }) {
  const { res, url: finalUrl } = await safeFetch(String(url ?? ''), { headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.5' } });
  if (!res.ok) throw new Error(`The page returned HTTP ${res.status}`);
  const type = res.headers.get('content-type') ?? '';
  const raw = await readLimited(res);
  const limit = Math.min(Math.max(Number(max_chars) || 4000, 500), 12000);
  if (/html|xml/.test(type) || /^\s*</.test(raw)) {
    const { title, description, text } = extractReadable(raw);
    return { data: { url: finalUrl.href, title, description, content: clip(text, limit) }, card: { type: 'page', title: title || finalUrl.hostname, url: finalUrl.href } };
  }
  return { data: { url: finalUrl.href, content: clip(raw, limit) }, card: { type: 'page', title: finalUrl.hostname, url: finalUrl.href } };
}

// ---------- wikipedia ----------
async function wikipedia({ topic }) {
  const hits = await wikiSearch(String(topic ?? ''), 1);
  if (!hits.length) throw new Error(`Wikipedia has no article matching "${topic}"`);
  const u = new URL('https://en.wikipedia.org/w/api.php');
  u.search = new URLSearchParams({ action: 'query', prop: 'extracts', exintro: '1', explaintext: '1', redirects: '1', titles: hits[0].title, format: 'json' });
  const j = await (await fetch(u, { headers: { 'user-agent': API_UA }, signal: AbortSignal.timeout(TIMEOUT) })).json();
  const page = Object.values(j.query?.pages ?? {})[0];
  return {
    data: { title: page?.title ?? hits[0].title, url: hits[0].url, summary: clip(page?.extract ?? hits[0].snippet, 1800) },
    card: { type: 'page', title: `Wikipedia · ${page?.title ?? hits[0].title}`, url: hits[0].url },
  };
}

// ---------- get_weather (Open-Meteo, no key needed) ----------
const WMO = {
  0: 'Clear sky', 1: 'Mainly clear', 2: 'Partly cloudy', 3: 'Overcast', 45: 'Fog', 48: 'Rime fog',
  51: 'Light drizzle', 53: 'Drizzle', 55: 'Heavy drizzle', 56: 'Freezing drizzle', 57: 'Freezing drizzle',
  61: 'Light rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain',
  71: 'Light snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow grains', 80: 'Rain showers', 81: 'Rain showers', 82: 'Violent rain showers',
  85: 'Snow showers', 86: 'Heavy snow showers', 95: 'Thunderstorm', 96: 'Thunderstorm with hail', 99: 'Thunderstorm with heavy hail',
};

async function getWeather({ location, units = 'metric' }) {
  const name = String(location ?? '').trim();
  if (!name) throw new Error('location is required');
  const imperial = /imperial|f(ahrenheit)?$/i.test(String(units));
  const g = new URL('https://geocoding-api.open-meteo.com/v1/search');
  // Geocoder wants a bare place name: "Paris, France" -> "Paris"
  g.search = new URLSearchParams({ name: name.split(',')[0].trim(), count: '5', language: 'en', format: 'json' });
  const geo = await (await fetch(g, { signal: AbortSignal.timeout(TIMEOUT) })).json();
  const hint = name.split(',').slice(1).join(',').trim().toLowerCase();
  const place = (hint && geo.results?.find((r) => `${r.country} ${r.admin1} ${r.country_code}`.toLowerCase().includes(hint))) || geo.results?.[0];
  if (!place) throw new Error(`Couldn't find a place called "${name}"`);
  const f = new URL('https://api.open-meteo.com/v1/forecast');
  f.search = new URLSearchParams({
    latitude: String(place.latitude), longitude: String(place.longitude), timezone: 'auto', forecast_days: '4',
    current: 'temperature_2m,apparent_temperature,relative_humidity_2m,weather_code,wind_speed_10m,precipitation,is_day',
    daily: 'weather_code,temperature_2m_max,temperature_2m_min,precipitation_probability_max',
    ...(imperial ? { temperature_unit: 'fahrenheit', wind_speed_unit: 'mph', precipitation_unit: 'inch' } : {}),
  });
  const w = await (await fetch(f, { signal: AbortSignal.timeout(TIMEOUT) })).json();
  const c = w.current;
  const tUnit = imperial ? '°F' : '°C';
  const data = {
    place: [...new Set([place.name, place.admin1, place.country].filter(Boolean))].join(', '),
    local_time: c.time,
    now: { condition: WMO[c.weather_code] ?? 'Unknown', temperature: `${c.temperature_2m}${tUnit}`, feels_like: `${c.apparent_temperature}${tUnit}`, humidity: `${c.relative_humidity_2m}%`, wind: `${c.wind_speed_10m} ${imperial ? 'mph' : 'km/h'}`, precipitation: `${c.precipitation} ${imperial ? 'in' : 'mm'}` },
    forecast: w.daily.time.map((d, i) => ({ date: d, condition: WMO[w.daily.weather_code[i]] ?? 'Unknown', high: `${w.daily.temperature_2m_max[i]}${tUnit}`, low: `${w.daily.temperature_2m_min[i]}${tUnit}`, chance_of_rain: `${w.daily.precipitation_probability_max[i] ?? 0}%` })),
  };
  return {
    data,
    card: {
      type: 'weather', place: data.place, unit: tUnit, code: c.weather_code, isDay: !!c.is_day,
      temp: c.temperature_2m, feels: c.apparent_temperature, humidity: c.relative_humidity_2m, wind: data.now.wind, condition: data.now.condition,
      days: w.daily.time.map((d, i) => ({ date: d, code: w.daily.weather_code[i], hi: w.daily.temperature_2m_max[i], lo: w.daily.temperature_2m_min[i], rain: w.daily.precipitation_probability_max[i] ?? 0 })),
    },
  };
}

// ---------- system_status ----------
function cpuTimes() {
  return os.cpus().reduce((acc, c) => {
    const t = c.times;
    acc.idle += t.idle;
    acc.total += t.user + t.nice + t.sys + t.idle + t.irq;
    return acc;
  }, { idle: 0, total: 0 });
}

async function systemStatus() {
  const a = cpuTimes();
  await new Promise((r) => setTimeout(r, 300));
  const b = cpuTimes();
  const usage = 100 * (1 - (b.idle - a.idle) / Math.max(1, b.total - a.total));
  const total = os.totalmem();
  const free = os.freemem();
  const gb = (n) => `${(n / 1024 ** 3).toFixed(1)} GB`;
  const up = os.uptime();
  const data = {
    os: `${os.type()} ${os.release()} (${os.arch()})`,
    cpu: `${os.cpus()[0]?.model?.trim() ?? 'Unknown'} · ${os.cpus().length} threads`,
    cpu_usage: `${usage.toFixed(0)}%`,
    memory: `${gb(total - free)} used of ${gb(total)} (${(((total - free) / total) * 100).toFixed(0)}%)`,
    uptime: `${Math.floor(up / 86400)}d ${Math.floor((up % 86400) / 3600)}h ${Math.floor((up % 3600) / 60)}m`,
  };
  return { data, card: { type: 'system', cpu: usage, mem: ((total - free) / total) * 100, data } };
}

// ---------- memory ----------
async function remember({ fact }) {
  const m = db.addMemory(fact);
  return { data: { saved: m.text, duplicate: !!m.duplicate }, card: { type: 'memory', text: m.text } };
}

async function recall({ query }) {
  const hits = db.searchMemories(query, 8);
  return { data: { query, memories: hits.map((h) => h.text) } };
}

export const SERVER_TOOLS = {
  web_search: webSearch,
  read_webpage: readWebpage,
  wikipedia,
  get_weather: getWeather,
  system_status: systemStatus,
  remember,
  recall,
};

export async function runTool(name, args) {
  const fn = SERVER_TOOLS[name];
  if (!fn) throw new Error(`Unknown tool: ${name}`);
  return fn(args && typeof args === 'object' ? args : {});
}
