// Tool registry. Server tools run in Node (network, disk); client tools run right here.
import { api } from './api.js';

// `params` follow JSON Schema so the prompt matches the format Qwen / Hermes models were trained on.
// Kept terse on purpose: every token here is re-read at the start of each new chat.
const S = { type: 'string' };
const str = (description) => ({ type: 'string', description });
export const TOOLS = [
  { name: 'web_search', label: 'Web search', server: true, desc: 'Search the web for news, prices, recent events or facts you are unsure of.', params: { query: S }, required: ['query'] },
  { name: 'read_webpage', label: 'Read web page', server: true, desc: 'Read the text of a web page.', params: { url: S }, required: ['url'] },
  { name: 'wikipedia', label: 'Wikipedia', server: true, desc: 'Encyclopedia summary of a topic.', params: { topic: S }, required: ['topic'] },
  { name: 'get_weather', label: 'Weather', server: true, desc: 'Current weather and forecast for a place.', params: { location: str('e.g. "Paris, France"') }, required: ['location'] },
  { name: 'calculate', label: 'Calculator', desc: 'Evaluate a math expression exactly.', params: { expression: str('e.g. "2450*0.18"') }, required: ['expression'] },
  { name: 'get_time', label: 'Clock', desc: 'Current time, optionally in an IANA timezone.', params: { timezone: S }, required: [] },
  { name: 'set_timer', label: 'Timers', desc: 'Start a countdown timer.', params: { seconds: { type: 'number' }, label: S }, required: ['seconds'] },
  { name: 'remember', label: 'Save memories', server: true, desc: 'Save a lasting fact about the user.', params: { fact: S }, required: ['fact'] },
  { name: 'recall', label: 'Search memories', server: true, desc: 'Search saved facts about the user.', params: { query: S }, required: ['query'] },
  { name: 'system_status', label: 'System status', server: true, desc: "This computer's CPU, memory and uptime.", params: {}, required: [] },
];

export const TOOL_NAMES = TOOLS.map((t) => t.name);

// ---------- calculator: recursive-descent parser, no eval ----------
const FUNCS = {
  sqrt: Math.sqrt, cbrt: Math.cbrt, abs: Math.abs, round: Math.round, floor: Math.floor, ceil: Math.ceil,
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan,
  log: Math.log10, log10: Math.log10, log2: Math.log2, ln: Math.log, exp: Math.exp,
};
const CONSTS = { pi: Math.PI, e: Math.E, tau: Math.PI * 2 };

export function calculate(expression) {
  const src = String(expression ?? '').toLowerCase().replace(/×/g, '*').replace(/÷/g, '/').replace(/,(?=\d{3}\b)/g, '').replace(/\*\*/g, '^');
  const toks = src.match(/\d*\.?\d+(?:e[+-]?\d+)?|[a-z_]\w*|[-+*/^%()!]/g);
  if (!toks || toks.join('') !== src.replace(/\s+/g, '')) throw new Error(`Can't parse "${expression}"`);
  let i = 0;
  const peek = () => toks[i];
  const take = (t) => { if (t && toks[i] !== t) throw new Error(`Expected "${t}"`); return toks[i++]; };
  const expr = () => { let v = term(); while (peek() === '+' || peek() === '-') v = take() === '+' ? v + term() : v - term(); return v; };
  const term = () => {
    let v = unary();
    while (['*', '/', '%'].includes(peek()) || (peek() && /^[\d.(a-z]/.test(peek()))) {
      const op = /^[*/%]$/.test(peek()) ? take() : '*'; // implicit multiplication: 2pi, 3(4+1)
      const r = unary();
      v = op === '*' ? v * r : op === '/' ? v / r : v % r;
    }
    return v;
  };
  const unary = () => (peek() === '-' ? (take(), -unary()) : peek() === '+' ? (take(), unary()) : power());
  const power = () => { const b = postfix(); return peek() === '^' ? (take(), b ** unary()) : b; };
  const postfix = () => {
    let v = atom();
    while (peek() === '!' || peek() === '%') {
      if (peek() === '%' && toks[i + 1] && /^[\d.(a-z]/.test(toks[i + 1])) break; // modulo, not percent
      if (take() === '!') { if (v < 0 || !Number.isInteger(v) || v > 170) throw new Error('Bad factorial'); let f = 1; for (let k = 2; k <= v; k++) f *= k; v = f; } else v /= 100;
    }
    return v;
  };
  const atom = () => {
    const t = take();
    if (t === undefined) throw new Error('Unexpected end of expression');
    if (t === '(') { const v = expr(); take(')'); return v; }
    if (/^[\d.]/.test(t)) return parseFloat(t);
    if (t in CONSTS) return CONSTS[t];
    if (t in FUNCS) { if (peek() === '(') { take('('); const v = expr(); take(')'); return FUNCS[t](v); } return FUNCS[t](unary()); }
    throw new Error(`Unknown symbol "${t}"`);
  };
  const v = expr();
  if (i < toks.length) throw new Error(`Unexpected "${toks[i]}"`);
  if (!Number.isFinite(v)) throw new Error('Result is not a finite number');
  return Number.isInteger(v) ? v : parseFloat(v.toPrecision(12));
}

function getTime({ timezone } = {}) {
  const opts = { dateStyle: 'full', timeStyle: 'short' };
  const tz = timezone && String(timezone).trim();
  try {
    const formatted = new Intl.DateTimeFormat(undefined, { ...opts, ...(tz ? { timeZone: tz } : {}) }).format(new Date());
    return { data: { timezone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone, now: formatted } };
  } catch {
    throw new Error(`Unknown timezone "${tz}". Use an IANA name like "Europe/London".`);
  }
}

/**
 * Run a tool. ctx = { timers } for client-side side effects.
 * Returns { ok, data?, card?, error?, ms }
 */
export async function runTool(name, args, ctx) {
  const t0 = performance.now();
  const def = TOOLS.find((t) => t.name === name);
  try {
    if (!def) throw new Error(`There is no tool called "${name}". Available: ${TOOL_NAMES.join(', ')}`);
    if (def.server) {
      const r = await api.tool(name, args);
      return { ...r, ms: Math.round(performance.now() - t0) };
    }
    let out;
    if (name === 'calculate') {
      const expression = args.expression ?? args.expr ?? args.input ?? Object.values(args)[0];
      const result = calculate(expression);
      out = { data: { expression, result }, card: { type: 'calc', expression, result } };
    } else if (name === 'get_time') {
      out = getTime(args);
    } else if (name === 'set_timer') {
      const seconds = Math.round(Number(args.seconds ?? (args.minutes ? args.minutes * 60 : NaN)));
      if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 86400) throw new Error('seconds must be between 1 and 86400');
      const t = ctx.timers.add(seconds, String(args.label ?? 'Timer').slice(0, 60));
      out = { data: { started: true, label: t.label, seconds, ends_at: new Date(t.endsAt).toLocaleTimeString() }, card: { type: 'timer', label: t.label, endsAt: t.endsAt } };
    }
    return { ok: true, ...out, ms: Math.round(performance.now() - t0) };
  } catch (e) {
    return { ok: false, error: e.message, ms: Math.round(performance.now() - t0) };
  }
}
