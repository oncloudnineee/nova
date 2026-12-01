// The agent loop: prompt → stream → detect tool calls → run tools → feed results back → repeat.
// Uses the Hermes/Qwen <tool_call> format in plain text, so it works with every engine and model.
import { TOOLS, TOOL_NAMES, runTool } from './tools.js';

const MAX_STEPS = 5;
const CHARS_PER_TOKEN = 3.3;

// The prompt is deliberately stable within a day (date, not time; memories in a fixed order),
// so engines can reuse the KV cache of the prefix between turns instead of re-reading it.
export function buildSystemPrompt(settings, memories, tools) {
  const today = new Intl.DateTimeFormat('en', { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' }).format(new Date());
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const name = settings.assistantName || 'Nova';
  const lines = [
    `You are ${name}, a sharp, warm and capable personal AI assistant running privately on the user's own computer.`,
    'Be concise and direct: lead with the answer, then add detail only if useful. Use Markdown (lists, tables, code blocks) when it helps.',
    `Today is ${today}. The user's timezone is ${tz}.`,
  ];
  if (settings.userName) lines.push(`The user's name is ${settings.userName}.`);
  if (settings.persona?.trim()) lines.push(`Instructions from the user: ${settings.persona.trim()}`);
  if (memories?.length) {
    lines.push('', '# What you know about the user (some in their own words)', ...[...memories].sort((a, b) => a.id - b.id).map((m) => `- ${m.text}`));
  }
  if (tools.length) {
    lines.push(
      '', '# Tools', '',
      'You may call one or more functions to assist with the user query.', '',
      'You are provided with function signatures within <tools></tools> XML tags:',
      '<tools>',
      ...tools.map((t) => JSON.stringify({ type: 'function', function: { name: t.name, description: t.desc, parameters: { type: 'object', properties: t.params, required: t.required } } })),
      '</tools>', '',
      'For each function call, return a json object with function name and arguments within <tool_call></tool_call> XML tags:',
      '<tool_call>',
      '{"name": <function-name>, "arguments": <args-json-object>}',
      '</tool_call>', '',
      '# Rules',
      '- You have no live data. For weather, news, prices, the time, or anything that changes, call a tool first. Never guess.',
      '- Use calculate for arithmetic, set_timer for timers, remember when the user shares a lasting fact about themselves.',
      '- Answer from <tool_response> results. Cite web sources as Markdown links.',
    );
  }
  return lines.join('\n');
}

// ---------- parsing ----------
export function splitThink(raw) {
  const s = raw.indexOf('<think>');
  const e = raw.indexOf('</think>');
  if (s !== -1) {
    if (e === -1) return { thinking: raw.slice(s + 7), rest: raw.slice(0, s), open: true };
    return { thinking: raw.slice(s + 7, e), rest: raw.slice(0, s) + raw.slice(e + 8), open: false };
  }
  if (e !== -1) return { thinking: raw.slice(0, e), rest: raw.slice(e + 8), open: false }; // template opened it for us
  return { thinking: '', rest: raw, open: false };
}

// Hide a tag that is still arriving token by token ("<tool_c…").
function stripPartialTag(text, tag) {
  for (let k = Math.min(tag.length - 1, text.length); k > 0; k--) {
    if (text.endsWith(tag.slice(0, k))) return text.slice(0, -k);
  }
  return text;
}

function coerce(v) {
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  if (v === 'true' || v === 'false') return v === 'true';
  return v;
}

function normalizeCall(o) {
  if (!o || typeof o !== 'object') return null;
  const name = o.name ?? o.function?.name ?? o.tool ?? o.tool_name;
  let args = o.arguments ?? o.parameters ?? o.args ?? o.function?.arguments ?? o.input ?? {};
  if (typeof args === 'string') { try { args = JSON.parse(args); } catch { args = { input: args }; } }
  return name ? { name: String(name), arguments: args && typeof args === 'object' ? args : {} } : null;
}

function parseCallBody(body) {
  const b = body.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  try { return normalizeCall(JSON.parse(b)); } catch { /* fall through */ }
  const s = b.indexOf('{');
  const e = b.lastIndexOf('}');
  if (s !== -1 && e > s) { try { return normalizeCall(JSON.parse(b.slice(s, e + 1))); } catch { /* fall through */ } }
  const fn = b.match(/<function=([\w.-]+)>/); // Qwen3-Coder / Qwen3.5 XML style
  if (fn) {
    const args = {};
    for (const p of b.matchAll(/<parameter=([\w.-]+)>([\s\S]*?)(?:<\/parameter>|$)/g)) args[p[1]] = coerce(p[2].trim());
    return { name: fn[1], arguments: args };
  }
  return null;
}

export function extractToolCalls(text) {
  const idx = text.indexOf('<tool_call>');
  if (idx !== -1) {
    const calls = [];
    for (const m of text.slice(idx).matchAll(/<tool_call>([\s\S]*?)(?:<\/tool_call>|$)/g)) {
      const c = parseCallBody(m[1]);
      if (c) calls.push(c);
    }
    return { visible: text.slice(0, idx).trim(), calls };
  }
  // Some models skip the tags and emit bare JSON (optionally fenced) naming a tool.
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, '');
  if (t.startsWith('{') && t.endsWith('}')) {
    try {
      const c = normalizeCall(JSON.parse(t));
      if (c && TOOL_NAMES.includes(c.name)) return { visible: '', calls: [c] };
    } catch { /* not a call */ }
  }
  return { visible: stripPartialTag(text, '<tool_call>').trim(), calls: [] };
}

// ---------- fast path: obvious commands skip the model's tool decision ----------
// Small local models sometimes "pretend" to call a tool. For unambiguous requests we run the
// tool deterministically first; the model then only has to phrase the answer.
const UNIT_SECONDS = { s: 1, sec: 1, second: 1, m: 60, min: 60, minute: 60, h: 3600, hr: 3600, hour: 3600 };
export function autoRoute(text, enabled) {
  const t = String(text ?? '').trim();
  const on = (n) => enabled.has(n);
  let m;
  if (on('remember') && (m = t.match(/^(?:please\s+|hey\s+\w+,?\s+)?remember\s+(?:that\s+)?(.{3,300}?)[.!]?$/i))) {
    return [{ name: 'remember', arguments: { fact: m[1].replace(/^\w/, (c) => c.toUpperCase()) } }];
  }
  if (on('set_timer') && (m = t.match(/\b(\d+(?:\.\d+)?)[\s-]*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b[\s-]*timer(?:\s+for\s+(?:the\s+)?(.{1,40}?))?[.!]?$/i)
      || t.match(/\btimer\s+for\s+(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b(?:\s+for\s+(?:the\s+)?(.{1,40}?))?[.!]?$/i))) {
    const unit = m[2].toLowerCase().replace(/s$/, '').replace(/^(sec|min|hr)s?$/, '$1');
    const seconds = Math.round(parseFloat(m[1]) * (UNIT_SECONDS[unit] ?? 60));
    return [{ name: 'set_timer', arguments: { seconds, label: m[3] ? m[3].replace(/^\w/, (c) => c.toUpperCase()) : 'Timer' } }];
  }
  if (on('get_weather') && (m = t.match(/\b(?:weather|temperature|forecast|how (?:hot|cold|warm))\b.*?\b(?:in|at|for)\s+([\p{L}][\p{L}\s.,'-]{1,60}?)(?:\s+(?:right now|now|today|tonight|tomorrow|this week|currently))?\s*\??$/iu))) {
    return [{ name: 'get_weather', arguments: { location: m[1].trim() } }];
  }
  if (on('calculate') && /^[\d\s.,+\-*/^%()×÷]+[=?]?$/.test(t) && /\d\s*[-+*/^%×÷]\s*[\d(]/.test(t)) {
    return [{ name: 'calculate', arguments: { expression: t.replace(/[=?]\s*$/, '') } }];
  }
  return [];
}

// ---------- context management ----------
function fitHistory(history, budgetChars) {
  const out = [];
  let used = 0;
  for (let k = history.length - 1; k >= 0; k--) {
    const m = history[k];
    let content = m.content ?? '';
    if (out.length === 0 && content.length > budgetChars) content = content.slice(0, budgetChars); // newest message always fits
    if (used + content.length > budgetChars && out.length) break;
    used += content.length;
    out.unshift({ role: m.role, content });
  }
  while (out.length && out[0].role !== 'user') out.shift(); // must start with a user turn
  return out;
}

function toolResponse(name, result, maxChars) {
  const payload = result.ok ? { name, content: result.data } : { name, error: result.error };
  let s = JSON.stringify(payload);
  if (s.length > maxChars) s = `${s.slice(0, maxChars)}…(truncated)`;
  return `<tool_response>\n${s}\n</tool_response>`;
}

/**
 * Run one assistant turn.
 * onUpdate(blocks, phase) is called as tokens and tools progress. Blocks:
 *   {type:'thinking', text, open, ms} · {type:'tool', name, args, status, result, card, ms} · {type:'text', text}
 */
export async function runAgent({ engine, settings, history, memories, ctx, onUpdate, onText, isStopped }) {
  const enabled = TOOLS.filter((t) => settings.tools?.[t.name] !== false);
  const system = buildSystemPrompt(settings, memories, enabled);
  const ctxTokens = settings.contextWindow || 4096;
  const maxTokens = settings.think ? Math.min(3072, Math.floor(ctxTokens * 0.45)) : Math.min(1536, Math.floor(ctxTokens * 0.35));
  const budget = Math.max(800, (ctxTokens - maxTokens) * CHARS_PER_TOKEN - system.length - 600);
  const convo = [{ role: 'system', content: system }, ...fitHistory(history, budget * 0.75)];
  const toolBudget = Math.max(600, Math.floor(budget * 0.25));

  const blocks = [];
  const stats = { tokens: 0, ms: 0, ttft: null, tps: null, approx: engine.kind !== 'webgpu' };
  let finalText = '';

  const routed = autoRoute(history.at(-1)?.content, new Set(enabled.map((t) => t.name)));
  if (routed.length) {
    const responses = [];
    for (const call of routed) {
      const block = { type: 'tool', name: call.name, args: call.arguments, status: 'running' };
      blocks.push(block);
      onUpdate(blocks, 'tool');
      const result = await runTool(call.name, call.arguments, ctx);
      Object.assign(block, { status: result.ok ? 'done' : 'error', error: result.error, card: result.card, ms: result.ms, summary: result.ok ? summarize(call.name, result.data) : result.error });
      onUpdate(blocks, 'tool');
      responses.push(toolResponse(call.name, result, toolBudget));
    }
    // Attach results to the user's own turn (fresh objects from fitHistory, so stored history is untouched).
    // Keeps the plain [system, …, user] shape every engine handles on a cold start.
    const last = convo[convo.length - 1];
    last.content += `\n\n(The assistant already ran the matching tool; result below. Reply to the user based on it, briefly.)\n${responses.join('\n')}`;
  }

  for (let step = 0; step < MAX_STEPS; step++) {
    let raw = '';
    let reasoning = '';
    let usage = null;
    let chunks = 0;
    const t0 = performance.now();
    let tFirst = 0;
    const thinkBlock = { type: 'thinking', text: '', open: true, ms: 0 };
    const textBlock = { type: 'text', text: '' };
    const startLen = blocks.length;

    for await (const ev of engine.stream(convo, { temperature: settings.temperature ?? 0.6, maxTokens, think: settings.think, stop: ['</tool_call>'] })) {
      if (ev.usage) usage = ev.usage;
      if (!ev.content && !ev.reasoning) continue;
      if (!tFirst) tFirst = performance.now();
      chunks++;
      raw += ev.content;
      reasoning += ev.reasoning;
      const { thinking, rest, open } = splitThink(raw);
      thinkBlock.text = (reasoning + thinking).trim();
      thinkBlock.open = open || (!!reasoning && !rest.trim());
      thinkBlock.ms = Math.round(performance.now() - (tFirst || t0));
      textBlock.text = extractToolCalls(rest).visible;
      blocks.length = startLen;
      if (thinkBlock.text) blocks.push(thinkBlock);
      if (textBlock.text) blocks.push(textBlock);
      // A tool call is being written: show its card right away instead of a silent pause.
      const tc = rest.indexOf('<tool_call>');
      if (tc !== -1) {
        const nm = rest.slice(tc).match(/"name"\s*:\s*"([\w.-]+)"|<function=([\w.-]+)/);
        blocks.push({ type: 'tool', name: nm?.[1] ?? nm?.[2] ?? '', args: {}, status: 'running', preparing: true });
      }
      onUpdate(blocks, tc !== -1 ? 'tool' : thinkBlock.open ? 'thinking' : 'writing', { tokens: chunks });
      if (textBlock.text) onText?.(textBlock.text, false);
    }
    blocks.length = startLen;
    if (thinkBlock.text) blocks.push(thinkBlock);
    if (textBlock.text) blocks.push(textBlock);

    const elapsed = performance.now() - t0;
    stats.ms += elapsed;
    stats.tokens += usage?.completion_tokens ?? chunks;
    if (stats.ttft === null && tFirst) stats.ttft = (usage?.extra?.time_to_first_token_s ?? (tFirst - t0) / 1000);
    stats.tps = usage?.extra?.decode_tokens_per_s ?? (chunks && tFirst ? chunks / ((performance.now() - tFirst) / 1000) : null);
    thinkBlock.open = false;

    const { rest } = splitThink(raw);
    const { visible, calls } = extractToolCalls(rest);
    if (!calls.length || isStopped() || step === MAX_STEPS - 1) {
      finalText = visible;
      onUpdate(blocks, 'done');
      onText?.(visible, true);
      break;
    }

    // Keep any text that preceded the call as its own block, then run the tools.
    convo.push({ role: 'assistant', content: `${rest.trim()}${/<\/tool_call>\s*$/.test(rest) ? '' : '</tool_call>'}` });
    const responses = [];
    for (const call of calls.slice(0, 3)) {
      const block = { type: 'tool', name: call.name, args: call.arguments, status: 'running' };
      blocks.push(block);
      onUpdate(blocks, 'tool');
      const result = await runTool(call.name, call.arguments, ctx);
      Object.assign(block, { status: result.ok ? 'done' : 'error', error: result.error, card: result.card, ms: result.ms, summary: result.ok ? summarize(call.name, result.data) : result.error });
      onUpdate(blocks, 'tool');
      responses.push(toolResponse(call.name, result, Math.floor(toolBudget / calls.length)));
      if (isStopped()) break;
    }
    if (isStopped()) { onUpdate(blocks, 'done'); break; }
    convo.push({ role: 'user', content: responses.join('\n') });
  }

  return { text: finalText, blocks, stats };
}

function summarize(name, data) {
  if (!data) return '';
  switch (name) {
    case 'web_search': return `${data.results?.length ?? 0} results${data.source === 'wikipedia' ? ' (Wikipedia)' : ''}`;
    case 'read_webpage': return data.title || data.url;
    case 'wikipedia': return data.title;
    case 'get_weather': return `${data.place}: ${data.now?.temperature}, ${data.now?.condition}`;
    case 'calculate': return `= ${data.result}`;
    case 'get_time': return data.now;
    case 'set_timer': return `${data.label} · ends ${data.ends_at}`;
    case 'remember': return data.duplicate ? 'Already known' : 'Saved';
    case 'recall': return `${data.memories?.length ?? 0} found`;
    case 'system_status': return `CPU ${data.cpu_usage} · RAM ${data.memory?.split(' (')[0]}`;
    default: return '';
  }
}
