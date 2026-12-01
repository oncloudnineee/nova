import { api } from './api.js';
import { hydrateIcons, icon, TOOL_ICONS, weatherIcon } from './icons.js';
import { renderMarkdown, esc } from './markdown.js';
import { WebGPUEngine, RemoteEngine, CURATED_MODELS, PROVIDER_PRESETS, prettyModel, gpuInfo } from './engine.js';
import { runAgent } from './agent.js';
import { TOOLS } from './tools.js';
import { Orb } from './orb.js';
import { Voice } from './voice.js';

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];
const clip = (s, n) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);
const nf1 = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 });

// ---------------------------------------------------------------- settings
const DEFAULTS = {
  engine: 'webgpu',
  webgpuModel: CURATED_MODELS[0].id,
  contextWindow: 4096,
  autoLoad: true,
  provider: { preset: 'ollama', baseUrl: PROVIDER_PRESETS[0].baseUrl, apiKey: '', model: '' },
  temperature: 0.6,
  think: false,
  assistantName: 'Nova',
  userName: '',
  persona: '',
  speak: false,
  handsFree: false,
  voiceURI: '',
  voiceRate: 1.05,
  theme: 'system',
  animate: true,
  tools: Object.fromEntries(TOOLS.map((t) => [t.name, true])),
};

function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('nova.settings') || '{}');
    return { ...DEFAULTS, ...s, provider: { ...DEFAULTS.provider, ...s.provider }, tools: { ...DEFAULTS.tools, ...s.tools } };
  } catch { return structuredClone(DEFAULTS); }
}
const S = loadSettings();
const saveSettings = () => { try { localStorage.setItem('nova.settings', JSON.stringify(S)); } catch { /* private mode */ } };

// ---------------------------------------------------------------- state & elements
const state = {
  version: '0.2.89',
  conversations: [],
  conv: null,
  busy: false,
  stopped: false,
  engine: null,
  status: 'idle', // idle | loading | ready | error
  loadedKey: null,
  loadPromise: null,
  progress: null,
  error: '',
  gpu: undefined,
  modelList: null,
  cached: {},
  detected: [],
  remoteModels: [],
  lastStats: null,
  voiceTurn: false,
  pendingDeletes: new Map(),
};

const els = {
  app: $('#app'), sidebar: $('#sidebar'), scrim: $('#scrim'), menuBtn: $('#menu-btn'),
  convList: $('#conv-list'), convSearch: $('#conv-search'), newChat: $('#new-chat'),
  title: $('#chat-title'), timers: $('#timers'), pill: $('#engine-pill'), pillModel: $('#engine-model'), pillSub: $('#engine-sub'), pillDot: $('#engine-dot'),
  chat: $('#chat'), welcome: $('#welcome'), greeting: $('#greeting'), engineCard: $('#engine-card'), suggestions: $('#suggestions'), messages: $('#messages'),
  form: $('#composer'), input: $('#composer-input'), send: $('#send-btn'), mic: $('#mic-btn'), think: $('#think-toggle'), speak: $('#speak-toggle'), stats: $('#stats'),
  settings: $('#settings-dialog'), settingsBody: $('#settings-body'), memory: $('#memory-dialog'), memoryList: $('#memory-list'), memoryAdd: $('#memory-add'), memoryInput: $('#memory-input'), memoryCount: $('#memory-count'),
  toasts: $('#toasts'), announcer: $('#announcer'),
};

const orb = new Orb($('#hero-orb'));
const setOrb = (s) => orb.set(s);

// ---------------------------------------------------------------- theme
function applyTheme() {
  const root = document.documentElement;
  if (S.theme === 'system') root.removeAttribute('data-theme');
  else root.dataset.theme = S.theme;
  Orb.paused = !S.animate;
  requestAnimationFrame(() => { orb.readColors(); orb.wake(); });
}

// ---------------------------------------------------------------- toasts
function toast(message, { action, timeout = 4500, tone } = {}) {
  const el = document.createElement('div');
  el.className = `toast${tone ? ` toast-${tone}` : ''}`;
  el.innerHTML = `<span>${esc(message)}</span>`;
  let done = false;
  const close = () => { if (done) return; done = true; el.classList.add('out'); setTimeout(() => el.remove(), 200); };
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'toast-action';
    b.textContent = action.label;
    b.onclick = () => { action.fn(); close(); };
    el.append(b);
  }
  els.toasts.append(el);
  setTimeout(close, timeout);
  return close;
}
const announce = (msg) => { els.announcer.textContent = ''; requestAnimationFrame(() => { els.announcer.textContent = msg; }); };

// ---------------------------------------------------------------- timers
class Timers {
  constructor() {
    try { this.list = JSON.parse(localStorage.getItem('nova.timers') || '[]'); } catch { this.list = []; }
    this.handle = null;
    // Timers that ran out while Nova was closed: mention them quietly, no chime.
    const missed = this.list.filter((t) => t.endsAt <= Date.now());
    if (missed.length) {
      this.list = this.list.filter((t) => t.endsAt > Date.now());
      this.save();
      setTimeout(() => toast(`Finished while Nova was closed: ${missed.map((t) => t.label).join(', ')}`, { timeout: 8000 }), 0);
    }
    setTimeout(() => this.tick(), 0);
  }
  save() { try { localStorage.setItem('nova.timers', JSON.stringify(this.list)); } catch { /* ignore */ } }
  add(seconds, label) {
    const t = { id: crypto.randomUUID(), label: label || 'Timer', endsAt: Date.now() + seconds * 1000 };
    this.list.push(t);
    this.save();
    this.tick();
    if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission().catch(() => {});
    return t;
  }
  cancel(id) { this.list = this.list.filter((t) => t.id !== id); this.save(); this.tick(); }
  tick() {
    const now = Date.now();
    for (const t of this.list.filter((x) => x.endsAt <= now)) this.fire(t);
    this.list = this.list.filter((x) => x.endsAt > now);
    els.timers.innerHTML = this.list.map((t) => `
      <span class="timer-chip">${icon('timer')}<span class="timer-label">${esc(clip(t.label, 18))}</span><span class="timer-left">${fmtLeft(t.endsAt - now)}</span>
        <button class="timer-x" type="button" data-cancel-timer="${t.id}" aria-label="Cancel ${esc(t.label)} timer">${icon('x')}</button></span>`).join('');
    for (const el of $$('[data-ends]')) el.textContent = fmtLeft(Number(el.dataset.ends) - now);
    clearTimeout(this.handle);
    if (this.list.length || $('[data-ends]')) this.handle = setTimeout(() => this.tick(), 1000 - (now % 1000) + 5);
  }
  fire(t) {
    chime();
    toast(`Timer done: ${t.label}`, { timeout: 12000, tone: 'accent' });
    if (voice.canSpeak) voice.speakNow(`Your ${t.label} timer is done.`);
    if (document.hidden && 'Notification' in window && Notification.permission === 'granted') new Notification('Nova', { body: `Timer done: ${t.label}` });
  }
}
function fmtLeft(ms) {
  if (ms <= 0) return 'done';
  const s = Math.ceil(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, '0');
  return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}
function chime() {
  try {
    const ac = new AudioContext();
    [0, 0.22, 0.44].forEach((at, i) => {
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = 'sine';
      o.frequency.value = [880, 1046.5, 1318.5][i];
      g.gain.setValueAtTime(0, ac.currentTime + at);
      g.gain.linearRampToValueAtTime(0.18, ac.currentTime + at + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, ac.currentTime + at + 0.6);
      o.connect(g).connect(ac.destination);
      o.start(ac.currentTime + at);
      o.stop(ac.currentTime + at + 0.65);
    });
    setTimeout(() => ac.close(), 1500);
  } catch { /* no audio */ }
}
const timers = new Timers();

// ---------------------------------------------------------------- voice
const voice = new Voice({
  onInterim: (text) => { els.input.value = text; autosize(); },
  onFinal: (text) => { state.voiceTurn = true; send(text); },
  onListenChange: (on, err) => {
    els.mic.classList.toggle('on', on);
    els.mic.setAttribute('aria-pressed', String(on));
    els.mic.setAttribute('aria-label', on ? 'Stop listening' : 'Speak a message (Alt+M)');
    setOrb(on ? 'listening' : state.busy ? 'writing' : 'idle');
    if (err === 'not-allowed') toast('Microphone access was blocked. Allow it from the address bar to talk to Nova.', { tone: 'warn' });
    else if (err === 'network') toast('Speech recognition needs an internet connection in this browser.', { tone: 'warn' });
  },
  onSpeakChange: (on) => {
    if (on) setOrb('speaking');
    else {
      if (!state.busy) setOrb('idle');
      if (S.handsFree && state.voiceTurn && !state.busy) setTimeout(() => voice.listen(), 250);
    }
  },
  onBoundary: () => orb.pulse(0.8),
});
voice.voiceURI = S.voiceURI;
voice.rate = S.voiceRate;

// ---------------------------------------------------------------- engine
const engineKey = () => (S.engine === 'webgpu' ? `webgpu|${S.webgpuModel}|${S.contextWindow}` : `remote|${S.provider.baseUrl}|${S.provider.model}|${S.provider.apiKey.length}`);
const engineReady = () => state.status === 'ready' && state.loadedKey === engineKey();
const currentModelLabel = () => (S.engine === 'webgpu' ? prettyModel(S.webgpuModel) : S.provider.model || 'No model chosen');
const providerName = () => PROVIDER_PRESETS.find((p) => p.id === S.provider.preset)?.name ?? 'Server';
const modelSupportsThink = () => S.engine !== 'webgpu' || /qwen3/i.test(S.webgpuModel);

const isGpuLost = (e) => /device (was )?lost|already been disposed|GPUDeviceLost/i.test(String(e?.message ?? e));

function friendlyError(e) {
  const m = String(e?.message ?? e);
  if (isGpuLost(e)) return 'The GPU reset, which usually means memory ran low. Try again to reload the model, or pick a smaller one in Settings.';
  if (/out of memory|OOM|allocation/i.test(m)) return 'The GPU ran out of memory. Pick a smaller model in Settings, or close other GPU-heavy tabs and apps.';
  if (/quota|QuotaExceeded|storage/i.test(m)) return 'The browser ran out of storage for this model. Free some disk space or choose a smaller model.';
  if (/Failed to fetch|NetworkError|network/i.test(m) && S.engine === 'webgpu') return "Couldn't download the model. Check your internet connection and try again.";
  if (/ECONNREFUSED|Couldn't reach/i.test(m)) return `${m}. Is ${providerName()} running?`;
  return m;
}

function onLoadProgress(r) {
  state.progress = { pct: Math.round((r.progress ?? 0) * 100), text: r.text ?? '' };
  scheduleEngineUi();
}

async function ensureEngine() {
  if (engineReady()) return state.engine;
  if (state.loadPromise && state.loadingKey === engineKey()) return state.loadPromise;
  state.loadingKey = engineKey();
  state.loadPromise = loadEngine().finally(() => { state.loadPromise = null; });
  return state.loadPromise;
}

async function loadEngine() {
  const key = engineKey();
  state.status = 'loading';
  state.error = '';
  state.progress = { pct: 0, text: '' };
  renderEngineUi();
  setOrb('loading');
  try {
    if (S.engine === 'webgpu') {
      if (!('gpu' in navigator)) throw new Error("This browser doesn't support WebGPU. Open Nova in Chrome or Edge, or use a server engine (Ollama, LM Studio or a cloud API) in Settings.");
      if (!(state.engine instanceof WebGPUEngine)) { await state.engine?.unload(); state.engine = new WebGPUEngine(state.version); }
      await state.engine.load(S.webgpuModel, { contextWindow: S.contextWindow, onProgress: onLoadProgress });
      state.cached[S.webgpuModel] = true;
    } else {
      if (state.engine instanceof WebGPUEngine) await state.engine.unload(); // free GPU memory
      state.engine = new RemoteEngine({ baseUrl: S.provider.baseUrl, apiKey: S.provider.apiKey });
      await state.engine.load(S.provider.model);
    }
    state.loadedKey = key;
    state.status = 'ready';
    if (!state.busy) setOrb('idle');
    return state.engine;
  } catch (e) {
    state.status = 'error';
    state.error = friendlyError(e);
    setOrb('error');
    throw e;
  } finally {
    renderEngineUi();
  }
}

let engineUiQueued = false;
function scheduleEngineUi() {
  if (engineUiQueued) return;
  engineUiQueued = true;
  requestAnimationFrame(() => { engineUiQueued = false; renderEngineUi(); });
}

function progressLabel() {
  const p = state.progress;
  if (!p) return 'Loading…';
  const mb = p.text.match(/(\d+)\s*MB fetched/i)?.[1];
  if (/fetching|download/i.test(p.text) && mb) return `Downloading · ${nf1.format(mb / 1024)} GB · ${p.pct}%`;
  if (/loading model from cache/i.test(p.text)) return `Loading from disk · ${p.pct}%`;
  if (/shader|compil|finish/i.test(p.text) || p.pct >= 100) return 'Preparing the GPU…';
  return `Starting · ${p.pct}%`;
}

function renderEngineUi() {
  const s = state.status;
  const ready = engineReady();
  els.pillModel.textContent = currentModelLabel();
  els.pillDot.className = `dot dot-${ready ? 'ready' : s === 'loading' ? 'loading' : s === 'error' ? 'error' : 'idle'}`;
  const where = S.engine === 'webgpu' ? 'On device' : providerName();
  els.pillSub.textContent = s === 'loading' ? progressLabel() : ready ? `${where} · ready` : s === 'error' ? `${where} · problem` : S.engine === 'webgpu' && !state.cached[S.webgpuModel] ? 'Not downloaded' : `${where} · not started`;
  els.think.disabled = !modelSupportsThink();
  els.think.title = modelSupportsThink() ? 'Reason step by step before answering: slower, but smarter' : 'This model has no thinking mode. Qwen3 models do.';
  renderEngineCard();
  if (els.settings.open) renderSettingsEngineStatus();
}

function renderEngineCard() {
  const s = state.status;
  const ready = engineReady();
  let html = '';
  const gpuLine = state.gpu ? `<span class="muted">GPU: ${esc(state.gpu.name)}</span>` : '';
  if (S.engine === 'webgpu' && !('gpu' in navigator)) {
    html = `<div class="card warn"><p><strong>This browser can’t run models on the GPU.</strong> Open Nova in Chrome or Edge, or connect Ollama, LM Studio or a cloud API instead.</p>
      <div class="card-actions"><button class="btn" type="button" data-open-settings>Connect a server…</button></div></div>`;
  } else if (s === 'loading') {
    const pct = state.progress?.pct ?? 0;
    html = `<div class="card"><div class="card-row"><strong>${esc(currentModelLabel())}</strong><span class="muted tabular">${esc(progressLabel())}</span></div>
      <div class="progress" role="progressbar" aria-label="Loading model" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${pct}"><span style="--p:${pct}%"></span></div>
      <p class="muted small">${S.engine === 'webgpu' && !state.cached[S.webgpuModel] ? 'First download only. After this it loads from disk in seconds and works offline.' : 'Loading into memory…'}</p></div>`;
  } else if (s === 'error') {
    html = `<div class="card warn"><p>${esc(state.error)}</p><div class="card-actions"><button class="btn primary" type="button" data-load-engine>Try again</button><button class="btn" type="button" data-open-settings>Settings…</button></div></div>`;
  } else if (ready) {
    const st = state.lastStats;
    html = `<p class="ready-line"><span class="dot dot-ready" aria-hidden="true"></span>${esc(currentModelLabel())} is ready${S.engine === 'webgpu' && state.gpu ? ` on ${esc(state.gpu.name)}` : ''}${st?.tps ? ` · ${nf1.format(st.tps)} tokens/s` : ''}</p>`;
  } else if (S.engine === 'webgpu') {
    const m = CURATED_MODELS.find((x) => x.id === S.webgpuModel);
    const vram = state.modelList?.find((x) => x.model_id === S.webgpuModel)?.vram_required_MB;
    const cached = state.cached[S.webgpuModel];
    html = `<div class="card"><div class="card-row"><strong>${esc(currentModelLabel())}</strong>${vram ? `<span class="muted tabular">${nf1.format(vram / 1024)} GB GPU memory</span>` : ''}</div>
      ${m ? `<p class="muted small">${esc(m.note)}</p>` : ''}
      <div class="card-actions"><button class="btn primary" type="button" data-load-engine>${icon(cached ? 'bolt' : 'download')}${cached ? 'Start' : 'Download and start'}</button><button class="btn ghost" type="button" data-open-settings>Change model…</button>${gpuLine}</div>
      ${state.gpu?.integrated ? `<p class="hint">${icon('alert')}<span>Running on integrated graphics. If you have an NVIDIA or AMD card, set your browser to <em>High performance</em> in Windows Settings › System › Display › Graphics to get a big speed-up.</span></p>` : ''}</div>`;
  } else {
    html = `<div class="card"><div class="card-row"><strong>${esc(currentModelLabel())}</strong><span class="muted">${esc(providerName())}</span></div>
      <div class="card-actions"><button class="btn primary" type="button" data-load-engine>Connect</button><button class="btn ghost" type="button" data-open-settings>Settings…</button></div></div>`;
  }
  els.engineCard.innerHTML = html;
}

// ---------------------------------------------------------------- conversations sidebar
function groupLabel(ts) {
  const d = new Date(ts);
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const diff = (today - new Date(d).setHours(0, 0, 0, 0)) / 86400000;
  if (diff <= 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff < 7) return 'Previous 7 days';
  if (diff < 30) return 'Previous 30 days';
  return new Intl.DateTimeFormat(undefined, { month: 'long', year: 'numeric' }).format(d);
}

function renderConvList() {
  const q = els.convSearch.value.trim().toLowerCase();
  const items = state.conversations.filter((c) => !state.pendingDeletes.has(c.id) && (!q || c.title.toLowerCase().includes(q)));
  if (!items.length) {
    els.convList.innerHTML = `<p class="empty-list">${q ? 'No chats match.' : 'Your chats will show up here.'}</p>`;
    return;
  }
  let html = '';
  let group = '';
  for (const c of items) {
    const g = groupLabel(c.updated_at);
    if (g !== group) { html += `${group ? '</ul>' : ''}<h2 class="group-label">${esc(g)}</h2><ul>`; group = g; }
    const current = state.conv?.id === c.id;
    html += `<li class="conv${current ? ' current' : ''}"><a href="#/c/${c.id}"${current ? ' aria-current="page"' : ''}>${esc(c.title)}</a>
      <button class="icon-btn conv-del" type="button" data-delete-conv="${c.id}" aria-label="Delete chat: ${esc(c.title)}">${icon('trash')}</button></li>`;
  }
  els.convList.innerHTML = html + '</ul>';
}

async function refreshConversations() {
  try { state.conversations = await api.conversations(); } catch (e) { toast(`Couldn't load chats: ${e.message}`, { tone: 'warn' }); }
  renderConvList();
}

function deleteConversation(id) {
  const conv = state.conversations.find((c) => c.id === id);
  if (!conv) return;
  const timer = setTimeout(() => {
    state.pendingDeletes.delete(id);
    api.deleteConversation(id).catch((e) => toast(`Delete failed: ${e.message}`, { tone: 'warn' }));
    state.conversations = state.conversations.filter((c) => c.id !== id);
  }, 6000);
  state.pendingDeletes.set(id, timer);
  if (state.conv?.id === id) location.hash = '#/';
  renderConvList();
  toast(`Deleted “${clip(conv.title, 40)}”`, {
    timeout: 6000,
    action: { label: 'Undo', fn: () => { clearTimeout(state.pendingDeletes.get(id)); state.pendingDeletes.delete(id); renderConvList(); } },
  });
}

// ---------------------------------------------------------------- routing
let suppressRoute = false;
async function route() {
  if (suppressRoute) { suppressRoute = false; return; }
  const id = location.hash.match(/^#\/c\/([\w-]+)/)?.[1];
  if (state.busy) stopGeneration();
  closeSidebar();
  if (id) {
    if (state.conv?.id === id) return;
    try {
      const c = await api.conversation(id);
      state.conv = c;
    } catch {
      toast('That chat no longer exists.', { tone: 'warn' });
      location.replace('#/');
      return;
    }
  } else {
    state.conv = null;
  }
  renderConversation();
  renderConvList();
  if (matchMedia('(pointer: fine)').matches) els.input.focus();
}

function renderConversation() {
  const c = state.conv;
  els.title.value = c?.title ?? 'New chat';
  els.title.disabled = !c;
  document.title = c ? `${c.title} · Nova` : 'Nova';
  els.messages.innerHTML = (c?.messages ?? []).map((m, i, arr) => messageHTML(m, i === arr.length - 1)).join('');
  els.welcome.hidden = !!c?.messages?.length;
  els.app.classList.toggle('has-messages', !!c?.messages?.length);
  if (!c) renderWelcome();
  scrollToBottom(true);
}

// ---------------------------------------------------------------- welcome
const SUGGESTIONS = [
  { label: 'Weather in Tokyo right now', prompt: 'What’s the weather in Tokyo right now?' },
  { label: 'Today’s top tech news', prompt: 'Search the web for today’s top tech news and summarize the three biggest stories.' },
  { label: 'A 5-minute tea timer', prompt: 'Set a 5 minute timer for tea.' },
  { label: 'An 18% tip on 2,450', prompt: 'What is an 18% tip on 2,450, and the total?' },
];

function renderWelcome() {
  const h = new Date().getHours();
  const part = h < 5 ? 'Up late' : h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : h < 22 ? 'Good evening' : 'Up late';
  els.greeting.innerHTML = `${esc(part)}${S.userName ? `, <em>${esc(S.userName)}</em>` : ''}.`;
  els.suggestions.innerHTML = SUGGESTIONS.map((s) => `<button class="suggestion" type="button" data-prompt="${esc(s.prompt)}">${esc(s.label)}</button>`).join('');
  renderEngineCard();
}

// ---------------------------------------------------------------- message rendering
function fmtSecs(ms) { return ms < 1000 ? `${Math.round(ms)} ms` : `${nf1.format(ms / 1000)} s`; }

function statsText(st) {
  if (!st?.tokens) return '';
  const parts = [];
  if (st.tps) parts.push(`${st.approx ? '≈' : ''}${nf1.format(st.tps)} tok/s`);
  if (st.ttft) parts.push(`${nf1.format(st.ttft)} s to first token`);
  parts.push(`${st.tokens} tokens`);
  return parts.join(' · ');
}

function cardHTML(card) {
  switch (card.type) {
    case 'weather': {
      const day = new Intl.DateTimeFormat(undefined, { weekday: 'short' });
      return `<div class="wx">
        <div class="wx-now">${icon(weatherIcon(card.code, card.isDay), 'wx-icon')}
          <div><div class="wx-temp tabular">${Math.round(card.temp)}<span>${esc(card.unit)}</span></div><div class="wx-cond">${esc(card.condition)}</div></div>
          <div class="wx-meta"><div class="wx-place">${esc(card.place)}</div><div class="muted small tabular">Feels ${Math.round(card.feels)}${esc(card.unit)} · Humidity ${card.humidity}% · Wind ${esc(card.wind)}</div></div></div>
        <ol class="wx-days">${card.days.map((d) => `<li><span class="muted small">${esc(day.format(new Date(`${d.date}T12:00`)))}</span>${icon(weatherIcon(d.code))}<span class="tabular small">${Math.round(d.hi)}° <span class="muted">${Math.round(d.lo)}°</span></span>${d.rain >= 30 ? `<span class="rain small tabular">${d.rain}%</span>` : ''}</li>`).join('')}</ol></div>`;
    }
    case 'sources':
      return `<ol class="sources">${card.items.slice(0, 5).map((s) => {
        let host = '';
        try { host = new URL(s.url).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
        return `<li><a href="${esc(s.url)}" target="_blank" rel="noopener noreferrer"><span class="src-host">${esc(host)}</span><span class="src-title">${esc(clip(s.title, 90))}</span></a></li>`;
      }).join('')}</ol>`;
    case 'page':
      return '';
    case 'calc':
      return `<div class="calc tabular"><span class="muted">${esc(String(card.expression))} =</span> <strong>${esc(String(card.result))}</strong></div>`;
    case 'timer':
      return `<div class="timer-card">${icon('timer')}<span>${esc(card.label)}</span><span class="tabular timer-left" data-ends="${card.endsAt}">${fmtLeft(card.endsAt - Date.now())}</span></div>`;
    case 'memory':
      return `<div class="memory-card">${icon('memory')}<span>${esc(card.text)}</span></div>`;
    case 'system':
      return `<div class="meters">${[['CPU', card.cpu], ['Memory', card.mem]].map(([n, v]) => `
        <div class="meter"><span class="small">${n}</span><span class="bar" role="meter" aria-label="${n} usage" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${Math.round(v)}"><span style="--p:${Math.round(v)}%"></span></span><span class="small tabular">${Math.round(v)}%</span></div>`).join('')}</div>`;
    default: return '';
  }
}

function toolHTML(b) {
  const def = TOOLS.find((t) => t.name === b.name);
  const argText = Object.values(b.args ?? {}).map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(', ');
  const status = b.status === 'running' ? '<span class="spinner" aria-label="Running"></span>' : b.status === 'error' ? `<span class="tool-state err">${icon('alert')}Failed</span>` : `<span class="tool-state ok">${icon('check')}<span class="tabular">${fmtSecs(b.ms ?? 0)}</span></span>`;
  const link = b.card?.type === 'page' ? `<a class="tool-link" href="${esc(b.card.url)}" target="_blank" rel="noopener noreferrer">${esc(clip(b.card.title, 70))}${icon('external')}</a>` : '';
  return `<div class="tool tool-${b.status}">
    <div class="tool-row">${icon(TOOL_ICONS[b.name] ?? 'bolt')}<span class="tool-name">${esc(def?.label ?? (b.name || 'Using a tool'))}</span><span class="tool-args">${esc(clip(argText, 90))}</span>${status}</div>
    ${b.status === 'error' && b.error ? `<div class="tool-error">${esc(b.error)}</div>` : ''}${link}${b.card ? cardHTML(b.card) : ''}</div>`;
}

function blocksHTML(blocks, live, prevOpen = {}) {
  return blocks.map((b, i) => {
    if (b.type === 'thinking') {
      const open = i in prevOpen ? prevOpen[i] : b.open;
      return `<details class="think" data-block="${i}"${open ? ' open' : ''}><summary>${icon('sparkle')}<span>${b.open && live ? 'Thinking…' : `Thought for ${fmtSecs(b.ms ?? 0)}`}</span></summary><div class="think-body">${esc(b.text)}</div></details>`;
    }
    if (b.type === 'tool') return toolHTML(b);
    return `<div class="prose">${renderMarkdown(b.text)}</div>`;
  }).join('');
}

function messageHTML(m, isLast) {
  if (m.role === 'user') {
    return `<li class="msg user" data-id="${m.id}"><div class="bubble">${esc(m.content)}</div></li>`;
  }
  const meta = m.meta ?? {};
  const blocks = meta.blocks?.length ? meta.blocks : [{ type: 'text', text: m.content }];
  return `<li class="msg assistant" data-id="${m.id}">
    <div class="body">${blocksHTML(blocks, false)}${meta.stopped ? '<p class="muted small">Stopped.</p>' : ''}${meta.error ? `<p class="msg-error">${esc(meta.error)}</p>` : ''}</div>
    <div class="msg-foot">
      <button class="icon-btn" type="button" data-copy-msg aria-label="Copy reply">${icon('copy')}</button>
      ${voice.canSpeak ? `<button class="icon-btn" type="button" data-speak-msg aria-label="Read reply aloud">${icon('volume')}</button>` : ''}
      ${isLast ? `<button class="icon-btn" type="button" data-regenerate aria-label="Regenerate reply">${icon('refresh')}</button>` : ''}
      <span class="foot-meta tabular">${esc([meta.model ? prettyModel(meta.model) : '', statsText(meta.stats)].filter(Boolean).join(' · '))}</span>
    </div></li>`;
}

function liveHTML(live) {
  const waited = performance.now() - (live.startedAt ?? performance.now());
  const phaseText = {
    loading: S.engine === 'webgpu' ? `Loading ${currentModelLabel()}… ${state.progress?.pct ?? 0}%` : 'Connecting…',
    thinking: 'Thinking…',
    starting: waited > 1500 ? 'Reading your message…' : '',
  }[live.phase] ?? '';
  const body = blocksHTML(live.blocks, true, live.prevOpen);
  const typing = !live.blocks.length && !live.error ? `<div class="typing"><span></span><span></span><span></span>${phaseText ? `<span class="muted small">${esc(phaseText)}</span>` : ''}</div>` : '';
  const err = live.error ? `<div class="msg-error">${esc(live.error)}<div class="card-actions"><button class="btn small" type="button" data-retry>Try again</button><button class="btn small ghost" type="button" data-open-settings>Settings…</button></div></div>` : '';
  return `<div class="body">${body}${typing}${err}</div>`;
}

function nearBottom() { const c = els.chat; return c.scrollHeight - c.scrollTop - c.clientHeight < 120; }
function scrollToBottom(force) { if (force || nearBottom()) els.chat.scrollTop = els.chat.scrollHeight; }

// ---------------------------------------------------------------- sending & generation
const titleFrom = (text) => clip(text.replace(/\s+/g, ' ').trim(), 48);

async function send(raw) {
  const text = String(raw ?? els.input.value).trim();
  if (!text || state.busy) return;
  els.input.value = '';
  autosize();
  state.busy = true;
  state.stopped = false;
  updateComposer();
  try {
    if (!state.conv) {
      const c = await api.createConversation(titleFrom(text));
      state.conv = { ...c, messages: [] };
      state.conversations.unshift(c);
      suppressRoute = true;
      location.hash = `#/c/${c.id}`;
      els.title.value = c.title;
      els.title.disabled = false;
      document.title = `${c.title} · Nova`;
      renderConvList();
    }
    const conv = state.conv;
    const msg = await api.addMessage(conv.id, { role: 'user', content: text });
    conv.messages.push(msg);
    $('[data-regenerate]', els.messages)?.remove();
    els.messages.insertAdjacentHTML('beforeend', messageHTML(msg));
    els.welcome.hidden = true;
    els.app.classList.add('has-messages');
    scrollToBottom(true);
    bumpConversation(conv.id);
    await generate(conv);
  } catch (e) {
    toast(e.message, { tone: 'warn' });
  } finally {
    state.busy = false;
    updateComposer();
    if (!voice.speaking && !voice.listening) setOrb(state.status === 'error' ? 'error' : 'idle');
  }
}

function bumpConversation(id) {
  const i = state.conversations.findIndex((c) => c.id === id);
  if (i > -1) { const [c] = state.conversations.splice(i, 1); c.updated_at = Date.now(); state.conversations.unshift(c); renderConvList(); }
}

async function generate(conv) {
  const li = document.createElement('li');
  li.className = 'msg assistant live';
  li.setAttribute('aria-busy', 'true');
  els.messages.append(li);
  const live = { blocks: [], phase: engineReady() ? 'starting' : 'loading', error: '', prevOpen: {} };
  let queued = false;
  const paint = () => {
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => {
      queued = false;
      for (const d of $$('details[data-user]', li)) live.prevOpen[d.dataset.block] = d.open;
      const stick = nearBottom();
      li.innerHTML = liveHTML(live);
      if (stick) scrollToBottom(true);
    });
  };
  paint();
  const progressTicker = setInterval(() => live.phase === 'loading' && paint(), 300);

  let engine;
  try {
    engine = await ensureEngine();
  } catch {
    clearInterval(progressTicker);
    live.error = state.error;
    paint();
    li.removeAttribute('aria-busy');
    return;
  }
  clearInterval(progressTicker);
  if (state.stopped) { li.remove(); return; }

  live.phase = 'starting';
  live.startedAt = performance.now();
  const waitTicker = setInterval(() => live.phase === 'starting' && paint(), 1000);
  paint();
  setOrb('thinking');
  const history = conv.messages.map((m) => ({ role: m.role, content: m.content }));
  // Recent memories only (not query-dependent) so the system prompt stays identical between turns.
  const memories = S.tools.remember || S.tools.recall ? await api.memoryContext('').catch(() => []) : [];
  const speakIt = S.speak && voice.canSpeak;
  if (speakIt) voice.cancelSpeech();

  let result = null;
  try {
    result = await runAgent({
      engine,
      settings: { ...S, think: S.think && modelSupportsThink() },
      history,
      memories,
      ctx: { timers },
      isStopped: () => state.stopped,
      onUpdate: (blocks, phase) => {
        live.blocks = blocks.map((b) => ({ ...b }));
        live.phase = phase;
        if (!voice.speaking) setOrb(phase === 'done' ? 'idle' : phase === 'tool' ? 'tool' : phase);
        paint();
      },
      onText: (text, final) => { if (speakIt && !state.stopped) voice.feed(text, final); },
    });
  } catch (e) {
    console.error('[nova] generation failed', e);
    live.error = friendlyError(e);
    if (isGpuLost(e)) {
      // The engine is unusable now; drop it so the next attempt reloads from the disk cache.
      state.engine?.unload().catch(() => {});
      state.engine = null;
      state.status = 'error';
      state.error = live.error;
      state.loadedKey = null;
      renderEngineUi();
    }
  }
  clearInterval(waitTicker);

  const blocks = (result?.blocks ?? live.blocks).map(slimBlock);
  const content = result?.text ?? '';
  if (!content && !blocks.length) {
    if (state.stopped) { li.remove(); return; }
    live.error ||= 'The model returned an empty reply. Try again, or switch to a larger model.';
    paint();
    li.removeAttribute('aria-busy');
    return;
  }
  const meta = { blocks, stats: result?.stats, model: engine.modelId, engine: engine.kind };
  if (state.stopped) meta.stopped = true;
  if (live.error) meta.error = live.error;
  try {
    const saved = await api.addMessage(conv.id, { role: 'assistant', content, meta });
    conv.messages.push(saved);
    if (li.isConnected) {
      li.outerHTML = messageHTML(saved, true);
      scrollToBottom();
    }
  } catch (e) {
    toast(`Couldn't save the reply: ${e.message}`, { tone: 'warn' });
  }
  if (result?.stats) { state.lastStats = result.stats; els.stats.textContent = statsText(result.stats); }
  if (blocks.some((b) => b.type === 'tool' && b.name === 'remember' && b.status === 'done')) refreshMemoryCount();
  announce(`${S.assistantName || 'Nova'} replied`);
}

function slimBlock(b) {
  if (b.type === 'thinking') return { type: 'thinking', text: b.text.slice(0, 8000), ms: b.ms };
  if (b.type === 'tool') return { type: 'tool', name: b.name, args: b.args, status: b.status === 'running' ? 'error' : b.status, error: b.error, summary: b.summary, card: b.card, ms: b.ms };
  return { type: 'text', text: b.text };
}

function stopGeneration() {
  if (!state.busy) return;
  state.stopped = true;
  state.engine?.stop();
  voice.cancelSpeech();
}

async function regenerate() {
  const conv = state.conv;
  if (!conv || state.busy) return;
  const last = conv.messages.at(-1);
  if (last?.role !== 'assistant') return;
  state.busy = true;
  state.stopped = false;
  updateComposer();
  try {
    await api.deleteMessagesFrom(conv.id, last.id);
    conv.messages.pop();
    els.messages.lastElementChild?.remove();
    await generate(conv);
  } catch (e) {
    toast(e.message, { tone: 'warn' });
  } finally {
    state.busy = false;
    updateComposer();
    if (!voice.speaking) setOrb('idle');
  }
}

async function retry() {
  const conv = state.conv;
  if (!conv || state.busy) return;
  els.messages.lastElementChild?.classList.contains('live') && els.messages.lastElementChild.remove();
  state.busy = true;
  state.stopped = false;
  updateComposer();
  try { await generate(conv); } finally { state.busy = false; updateComposer(); }
}

// ---------------------------------------------------------------- composer
const supportsFieldSizing = CSS.supports('field-sizing', 'content');
function autosize() {
  if (supportsFieldSizing) return;
  els.input.style.height = 'auto';
  els.input.style.height = `${Math.min(els.input.scrollHeight, 220)}px`;
}

function updateComposer() {
  els.send.innerHTML = icon(state.busy ? 'stop' : 'arrow-up');
  els.send.setAttribute('aria-label', state.busy ? 'Stop generating (Esc)' : 'Send message');
  els.send.classList.toggle('stop', state.busy);
  els.think.setAttribute('aria-pressed', String(!!S.think));
  els.speak.setAttribute('aria-pressed', String(!!S.speak));
  els.speak.hidden = !voice.canSpeak;
  els.mic.hidden = !voice.canListen;
}

// ---------------------------------------------------------------- settings dialog
function radio(name, value, current, label, sub = '') {
  return `<label class="opt"><input type="radio" name="${name}" value="${esc(value)}"${value === current ? ' checked' : ''}><span class="opt-main"><span class="opt-label">${label}</span>${sub ? `<span class="opt-sub">${sub}</span>` : ''}</span></label>`;
}

function renderSettings() {
  const tools = TOOLS.map((t) => `<label class="check"><input type="checkbox" name="tool:${t.name}"${S.tools[t.name] ? ' checked' : ''}><span><span>${esc(t.label)}</span><span class="opt-sub">${esc(t.desc)}</span></span></label>`).join('');
  const voices = voice.voices();
  els.settingsBody.innerHTML = `
    <section class="set">
      <h3>Engine</h3>
      <div class="seg" role="radiogroup" aria-label="Where the model runs">
        ${radio('engine', 'webgpu', S.engine, 'On this device', 'Private, works offline')}
        ${radio('engine', 'remote', S.engine, 'Server or API', 'Ollama, LM Studio, cloud')}
      </div>
      <div id="engine-panel"></div>
      <p class="engine-status small" id="settings-engine-status"></p>
    </section>

    <section class="set">
      <h3>Personal</h3>
      <div class="field-grid">
        <label class="field"><span>Your name</span><input name="userName" type="text" autocomplete="given-name" value="${esc(S.userName)}" placeholder="Optional…"></label>
        <label class="field"><span>Assistant name</span><input name="assistantName" type="text" autocomplete="off" value="${esc(S.assistantName)}" placeholder="Nova"></label>
      </div>
      <label class="field"><span>Custom instructions</span><textarea name="persona" rows="3" placeholder="e.g. Keep answers short. Use metric units. I’m learning Python…">${esc(S.persona)}</textarea></label>
      <label class="field"><span>Creativity <output class="tabular" id="temp-out">${S.temperature.toFixed(1)}</output></span><input name="temperature" type="range" min="0" max="1.5" step="0.1" value="${S.temperature}"></label>
    </section>

    <section class="set">
      <h3>Voice</h3>
      ${voice.canSpeak ? `
      <label class="check"><input type="checkbox" name="speak"${S.speak ? ' checked' : ''}><span><span>Read replies aloud</span><span class="opt-sub">Starts speaking as soon as the first sentence is ready.</span></span></label>
      <label class="check"><input type="checkbox" name="handsFree"${S.handsFree ? ' checked' : ''}${voice.canListen ? '' : ' disabled'}><span><span>Hands-free conversation</span><span class="opt-sub">After a spoken question, Nova listens again once it finishes talking.</span></span></label>
      <div class="field-grid">
        <label class="field"><span>Voice</span><select name="voiceURI"><option value="">System default</option>${voices.map((v) => `<option value="${esc(v.voiceURI)}"${v.voiceURI === S.voiceURI ? ' selected' : ''}>${esc(v.name)}${v.localService ? '' : ' (online)'}</option>`).join('')}</select></label>
        <label class="field"><span>Speed <output class="tabular" id="rate-out">${S.voiceRate.toFixed(2)}×</output></span><input name="voiceRate" type="range" min="0.7" max="1.6" step="0.05" value="${S.voiceRate}"></label>
      </div>
      <button class="btn small" type="button" data-test-voice>${icon('volume')}Test voice</button>` : '<p class="muted small">This browser has no speech synthesis.</p>'}
      ${voice.canListen ? '<p class="muted small">Speech-to-text uses your browser’s recognizer; in Chrome and Edge that runs through the browser maker’s servers.</p>' : '<p class="muted small">This browser has no speech recognition, so the microphone button is hidden.</p>'}
    </section>

    <section class="set">
      <h3>Tools</h3>
      <div class="checks">${tools}</div>
    </section>

    <section class="set">
      <h3>Appearance</h3>
      <div class="seg" role="radiogroup" aria-label="Theme">
        ${radio('theme', 'system', S.theme, 'System')}${radio('theme', 'light', S.theme, 'Light')}${radio('theme', 'dark', S.theme, 'Dark')}
      </div>
      <label class="check"><input type="checkbox" name="animate"${S.animate ? ' checked' : ''}><span><span>Animate the orb</span><span class="opt-sub">Turn off for a completely still interface.</span></span></label>
    </section>

    <section class="set about">
      <h3>About</h3>
      <p class="muted small">Nova · WebLLM ${esc(state.version)} · chats and memories are saved in the <code>data</code> folder next to the app. Shortcuts: <kbd>Alt&nbsp;N</kbd> new chat, <kbd>Alt&nbsp;M</kbd> talk, <kbd>/</kbd> focus the message box, <kbd>Esc</kbd> stop.</p>
    </section>`;
  renderEnginePanel();
  renderSettingsEngineStatus();
}

function renderEnginePanel() {
  const panel = $('#engine-panel', els.settingsBody);
  if (!panel) return;
  if (S.engine === 'webgpu') {
    const list = state.modelList ?? [];
    const vram = (id) => list.find((x) => x.model_id === id)?.vram_required_MB;
    const curated = CURATED_MODELS.map((m) => {
      const v = vram(m.id);
      const cached = state.cached[m.id];
      return `<div class="model-row">${radio('webgpuModel', m.id, S.webgpuModel, `${esc(m.label)}${cached ? ' <span class="badge">Downloaded</span>' : ''}`, `${esc(m.note)}${v ? ` · ${nf1.format(v / 1024)} GB GPU memory` : ''}`)}
        ${cached ? `<button class="icon-btn" type="button" data-delete-model="${esc(m.id)}" aria-label="Delete downloaded ${esc(m.label)}">${icon('trash')}</button>` : ''}</div>`;
    }).join('');
    const isCurated = CURATED_MODELS.some((m) => m.id === S.webgpuModel);
    panel.innerHTML = `
      ${state.gpu ? `<p class="muted small">GPU: ${esc(state.gpu.name)}${state.gpu.integrated ? ' (integrated). For a faster discrete GPU, set your browser to High performance in Windows graphics settings.' : ''}</p>` : '<p class="muted small">No WebGPU adapter found in this browser.</p>'}
      <div class="models" role="radiogroup" aria-label="Model">${curated}</div>
      <details class="more"><summary>All ${list.length || ''} models</summary>
        <label class="field"><span class="visually-hidden">Any WebLLM model</span><select name="webgpuModelAll">${!isCurated ? '' : '<option value="">Choose…</option>'}${list.map((m) => `<option value="${esc(m.model_id)}"${m.model_id === S.webgpuModel ? ' selected' : ''}>${esc(m.model_id)}${m.vram_required_MB ? ` · ${nf1.format(m.vram_required_MB / 1024)} GB` : ''}</option>`).join('')}</select></label>
      </details>
      <div class="field-grid">
        <label class="field"><span>Context length</span><select name="contextWindow">${[2048, 4096, 8192, 16384].map((n) => `<option value="${n}"${n === S.contextWindow ? ' selected' : ''}>${n / 1024}K tokens${n === 4096 ? ' (default)' : n > 4096 ? ' (more memory)' : ''}</option>`).join('')}</select></label>
        <label class="check inline"><input type="checkbox" name="autoLoad"${S.autoLoad ? ' checked' : ''}><span><span>Start automatically</span><span class="opt-sub">Load a downloaded model on launch.</span></span></label>
      </div>
      <button class="btn primary" type="button" data-load-engine>${engineReady() ? 'Loaded' : state.cached[S.webgpuModel] ? 'Load model' : 'Download and load'}</button>`;
  } else {
    const preset = PROVIDER_PRESETS.find((p) => p.id === S.provider.preset) ?? PROVIDER_PRESETS.at(-1);
    const detected = new Set(state.detected.map((d) => d.id));
    panel.innerHTML = `
      <div class="field-grid">
        <label class="field"><span>Provider</span><select name="preset">${PROVIDER_PRESETS.map((p) => `<option value="${p.id}"${p.id === preset.id ? ' selected' : ''}>${esc(p.name)}${detected.has(p.id) ? ' (running)' : ''}</option>`).join('')}</select></label>
        <label class="field"><span>Server URL</span><input name="baseUrl" type="url" inputmode="url" spellcheck="false" autocomplete="off" value="${esc(S.provider.baseUrl)}" placeholder="http://127.0.0.1:11434/v1…"></label>
      </div>
      ${preset.key ? `<label class="field"><span>API key</span><input name="apiKey" type="password" autocomplete="off" spellcheck="false" value="${esc(S.provider.apiKey)}" placeholder="Paste your key…"><span class="opt-sub">Saved only in this browser and sent only to ${esc(preset.name === 'Custom (OpenAI-compatible)' ? 'the server above' : preset.name)}.</span></label>` : ''}
      <label class="field"><span>Model</span><input name="model" type="text" list="remote-models" spellcheck="false" autocomplete="off" value="${esc(S.provider.model)}" placeholder="${preset.id === 'ollama' ? 'e.g. qwen3:4b…' : 'Model name…'}"><datalist id="remote-models">${state.remoteModels.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist></label>
      <div class="card-actions"><button class="btn" type="button" data-fetch-models>${icon('refresh')}Find models</button><button class="btn primary" type="button" data-load-engine>Connect</button></div>
      ${preset.id === 'ollama' && !detected.has('ollama') ? '<p class="muted small">Ollama isn’t running. Install it from ollama.com, then run <code>ollama pull qwen3:4b</code>.</p>' : ''}`;
  }
}

function renderSettingsEngineStatus() {
  const el = $('#settings-engine-status', els.settingsBody);
  if (!el) return;
  el.className = `engine-status small${state.status === 'error' ? ' err' : ''}`;
  el.textContent = state.status === 'loading' ? progressLabel() : engineReady() ? `${currentModelLabel()} is loaded and ready.` : state.status === 'error' ? state.error : '';
  const btn = $('#engine-panel [data-load-engine]', els.settingsBody);
  if (btn) {
    btn.disabled = state.status === 'loading' || engineReady();
    btn.textContent = state.status === 'loading' ? 'Loading…' : engineReady() ? (S.engine === 'webgpu' ? 'Loaded' : 'Connected') : S.engine === 'webgpu' ? (state.cached[S.webgpuModel] ? 'Load model' : 'Download and load') : 'Connect';
  }
}

async function fetchRemoteModels(quiet) {
  try {
    const eng = new RemoteEngine({ baseUrl: S.provider.baseUrl, apiKey: S.provider.apiKey });
    state.remoteModels = await eng.listModels();
    if (!S.provider.model && state.remoteModels.length) { S.provider.model = state.remoteModels[0]; saveSettings(); }
    renderEnginePanel();
    if (!quiet) toast(`${state.remoteModels.length} models found`);
  } catch (e) {
    if (!quiet) toast(friendlyError(e), { tone: 'warn' });
  }
}

function onSettingsInput(e) {
  const t = e.target;
  const name = t.name;
  if (!name) return;
  const val = t.type === 'checkbox' ? t.checked : t.value;
  if (name.startsWith('tool:')) S.tools[name.slice(5)] = val;
  else if (name === 'engine') { S.engine = val; renderEnginePanel(); if (val === 'remote') detect(); }
  else if (name === 'webgpuModel' || name === 'webgpuModelAll') {
    if (val) {
      S.webgpuModel = val;
      renderEnginePanel();
      $(`[name="${name}"]${name === 'webgpuModel' ? ':checked' : ''}`, els.settingsBody)?.focus({ preventScroll: true }); // keep keyboard position
    }
  }
  else if (name === 'contextWindow') S.contextWindow = Number(val);
  else if (name === 'temperature') { S.temperature = Number(val); $('#temp-out').textContent = S.temperature.toFixed(1); }
  else if (name === 'voiceRate') { S.voiceRate = voice.rate = Number(val); $('#rate-out').textContent = `${S.voiceRate.toFixed(2)}×`; }
  else if (name === 'voiceURI') S.voiceURI = voice.voiceURI = val;
  else if (name === 'preset') {
    const p = PROVIDER_PRESETS.find((x) => x.id === val);
    S.provider = { ...S.provider, preset: val, baseUrl: p.baseUrl || S.provider.baseUrl, model: '' };
    state.remoteModels = state.detected.find((d) => d.id === val)?.models ?? [];
    if (state.remoteModels.length) S.provider.model = state.remoteModels[0];
    renderEnginePanel();
  }
  else if (['baseUrl', 'apiKey', 'model'].includes(name)) S.provider[name] = val.trim();
  else if (name === 'theme') { S.theme = val; applyTheme(); }
  else if (name === 'animate') { S.animate = val; applyTheme(); }
  else if (name in S) S[name] = typeof S[name] === 'string' ? val : val;
  saveSettings();
  if (['userName'].includes(name) && !state.conv) renderWelcome();
  updateComposer();
  renderEngineUi();
}

async function detect() {
  try { state.detected = await api.detectProviders(); } catch { state.detected = []; }
  const cur = state.detected.find((d) => d.id === S.provider.preset);
  if (cur && !state.remoteModels.length) state.remoteModels = cur.models;
  if (els.settings.open && S.engine === 'remote') renderEnginePanel();
}

function openSettings() {
  closeSidebar();
  renderSettings();
  els.settings.showModal();
  if (!state.modelList && S.engine === 'webgpu') loadModelInfo().then(() => els.settings.open && renderEnginePanel());
  if (S.engine === 'remote') detect();
}

// ---------------------------------------------------------------- memory dialog
async function refreshMemoryCount() {
  try {
    const list = await api.memories();
    els.memoryCount.textContent = list.length ? String(list.length) : '';
    return list;
  } catch { return []; }
}

async function openMemory() {
  closeSidebar();
  els.memory.showModal();
  await renderMemoryList();
}

async function renderMemoryList() {
  const list = await refreshMemoryCount();
  const df = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium' });
  els.memoryList.innerHTML = list.length
    ? list.map((m) => `<li><span class="mem-text">${esc(m.text)}</span><span class="muted small">${esc(df.format(m.created_at))}</span><button class="icon-btn" type="button" data-delete-memory="${m.id}" aria-label="Forget: ${esc(clip(m.text, 40))}">${icon('trash')}</button></li>`).join('')
    : '<li class="empty-list">Nothing yet. Tell Nova something about yourself, or add it here.</li>';
}

// ---------------------------------------------------------------- sidebar (mobile)
function openSidebar() { els.app.classList.add('sidebar-open'); els.scrim.hidden = false; els.menuBtn.setAttribute('aria-expanded', 'true'); els.newChat.focus(); }
function closeSidebar() { if (!els.app.classList.contains('sidebar-open')) return; els.app.classList.remove('sidebar-open'); els.scrim.hidden = true; els.menuBtn.setAttribute('aria-expanded', 'false'); }

// ---------------------------------------------------------------- events
els.form.addEventListener('submit', (e) => { e.preventDefault(); if (state.busy) stopGeneration(); else { state.voiceTurn = false; send(); } });
els.input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); if (!state.busy) { state.voiceTurn = false; send(); } }
});
els.input.addEventListener('input', autosize);
els.think.addEventListener('click', () => { S.think = !S.think; saveSettings(); updateComposer(); });
els.speak.addEventListener('click', () => { S.speak = !S.speak; if (!S.speak) voice.cancelSpeech(); saveSettings(); updateComposer(); });
els.mic.addEventListener('click', () => (voice.listening ? voice.stopListening() : voice.listen()));
els.pill.addEventListener('click', openSettings);
$('#open-settings').addEventListener('click', openSettings);
$('#open-memory').addEventListener('click', openMemory);
els.menuBtn.addEventListener('click', openSidebar);
$('#sidebar-close').addEventListener('click', closeSidebar);
els.scrim.addEventListener('click', closeSidebar);
els.convSearch.addEventListener('input', renderConvList);
els.newChat.addEventListener('click', () => closeSidebar());

els.title.addEventListener('change', async () => {
  const c = state.conv;
  const title = els.title.value.trim();
  if (!c || !title || title === c.title) { els.title.value = c?.title ?? 'New chat'; return; }
  c.title = title;
  document.title = `${title} · Nova`;
  const item = state.conversations.find((x) => x.id === c.id);
  if (item) item.title = title;
  renderConvList();
  api.renameConversation(c.id, title).catch((e) => toast(e.message, { tone: 'warn' }));
});
els.title.addEventListener('keydown', (e) => { if (e.key === 'Enter') els.title.blur(); if (e.key === 'Escape') { els.title.value = state.conv?.title ?? 'New chat'; els.title.blur(); } });

for (const d of [els.settings, els.memory]) {
  d.addEventListener('click', (e) => { if (e.target === d || e.target.closest('[data-close]')) d.close(); });
}
els.settingsBody.addEventListener('change', onSettingsInput);
els.settingsBody.addEventListener('input', (e) => { if (e.target.type === 'range' || e.target.type === 'text' || e.target.type === 'password' || e.target.type === 'url' || e.target.tagName === 'TEXTAREA') onSettingsInput(e); });

els.memoryAdd.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.memoryInput.value.trim();
  if (!text) { els.memoryInput.focus(); return; }
  try { await api.addMemory(text); els.memoryInput.value = ''; await renderMemoryList(); } catch (err) { toast(err.message, { tone: 'warn' }); }
});

document.addEventListener('toggle', (e) => { if (e.target.matches?.('details.think') && e.isTrusted) e.target.dataset.user = '1'; }, true);
document.addEventListener('pointerdown', (e) => { const d = e.target.closest?.('details.think'); if (d) d.dataset.user = '1'; });

// Delegated click actions
document.addEventListener('click', async (e) => {
  const t = e.target.closest('button, [data-prompt]');
  if (!t) return;
  if (t.dataset.prompt) { els.input.value = t.dataset.prompt; send(); return; }
  if (t.hasAttribute('data-load-engine')) { ensureEngine().catch(() => {}); return; }
  if (t.hasAttribute('data-open-settings')) { openSettings(); return; }
  if (t.hasAttribute('data-retry')) { retry(); return; }
  if (t.hasAttribute('data-regenerate')) { regenerate(); return; }
  if (t.dataset.deleteConv) { deleteConversation(t.dataset.deleteConv); return; }
  if (t.dataset.cancelTimer) { timers.cancel(t.dataset.cancelTimer); return; }
  if (t.hasAttribute('data-copy-code')) {
    await navigator.clipboard.writeText(t.closest('.code').querySelector('code').textContent);
    t.textContent = 'Copied';
    setTimeout(() => { t.textContent = 'Copy'; }, 1400);
    return;
  }
  if (t.hasAttribute('data-copy-msg') || t.hasAttribute('data-speak-msg')) {
    const id = Number(t.closest('.msg')?.dataset.id);
    const m = state.conv?.messages.find((x) => x.id === id);
    if (!m) return;
    if (t.hasAttribute('data-copy-msg')) { await navigator.clipboard.writeText(m.content); toast('Copied to clipboard'); }
    else { voice.cancelSpeech(); voice.speakNow(m.content); }
    return;
  }
  if (t.hasAttribute('data-test-voice')) { voice.cancelSpeech(); voice.speakNow(`Hi${S.userName ? ` ${S.userName}` : ''}, I'm ${S.assistantName || 'Nova'}. This is how I sound.`); return; }
  if (t.hasAttribute('data-fetch-models')) { fetchRemoteModels(false); return; }
  if (t.dataset.deleteModel) {
    const id = t.dataset.deleteModel;
    if (!confirm(`Delete the downloaded ${prettyModel(id)} files from this browser? You can download it again later.`)) return;
    try {
      const eng = state.engine instanceof WebGPUEngine ? state.engine : new WebGPUEngine(state.version);
      await eng.deleteCached(id);
      state.cached[id] = false;
      if (state.loadedKey?.includes(id)) { state.loadedKey = null; state.status = 'idle'; }
      renderEnginePanel();
      renderEngineUi();
      toast(`${prettyModel(id)} deleted`);
    } catch (err) { toast(err.message, { tone: 'warn' }); }
    return;
  }
  if (t.dataset.deleteMemory) {
    const id = Number(t.dataset.deleteMemory);
    const li = t.closest('li');
    li.hidden = true;
    let undone = false;
    toast('Memory forgotten', { timeout: 5000, action: { label: 'Undo', fn: () => { undone = true; li.hidden = false; } } });
    setTimeout(async () => { if (!undone) { await api.deleteMemory(id).catch(() => {}); refreshMemoryCount(); } }, 5000);
  }
});

document.addEventListener('keydown', (e) => {
  const typing = e.target.closest?.('input, textarea, select, [contenteditable]');
  if (e.key === 'Escape') {
    if (els.app.classList.contains('sidebar-open')) { closeSidebar(); els.menuBtn.focus(); return; }
    if (state.busy) { stopGeneration(); return; }
    if (voice.listening) voice.stopListening();
    if (voice.speaking) voice.cancelSpeech();
  }
  if (e.altKey && !e.ctrlKey && !e.metaKey) {
    if (e.code === 'KeyN') { e.preventDefault(); location.hash = '#/'; els.input.focus(); }
    if (e.code === 'KeyM' && voice.canListen) { e.preventDefault(); voice.listening ? voice.stopListening() : voice.listen(); }
  }
  if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey) { e.preventDefault(); els.input.focus(); }
});

window.addEventListener('hashchange', route);
window.addEventListener('beforeunload', (e) => { if (state.busy) e.preventDefault(); });
if (voice.canSpeak) voice.onVoices = () => { if (els.settings.open) renderSettings(); };

// ---------------------------------------------------------------- boot
async function loadModelInfo() {
  if (!('gpu' in navigator)) return;
  const eng = state.engine instanceof WebGPUEngine ? state.engine : new WebGPUEngine(state.version);
  try {
    state.modelList = await eng.modelInfo();
    const ids = new Set([...CURATED_MODELS.map((m) => m.id), S.webgpuModel]);
    await Promise.all([...ids].map(async (id) => { state.cached[id] = await eng.isCached(id); }));
  } catch { /* offline or blocked */ }
}

async function boot() {
  applyTheme();
  hydrateIcons();
  updateComposer();
  renderWelcome();
  try { state.version = (await api.health()).webllm; } catch { toast('Nova’s server isn’t responding. Start it with “npm start”.', { tone: 'warn', timeout: 10000 }); }
  await route();
  refreshConversations();
  refreshMemoryCount();
  renderEngineUi();
  state.gpu = await gpuInfo();
  renderEngineUi();
  if (S.engine === 'webgpu') {
    await loadModelInfo();
    renderEngineUi();
    if (S.autoLoad && state.cached[S.webgpuModel]) ensureEngine().catch(() => {});
  } else {
    detect();
  }
}

// Handy for poking at things from DevTools: __nova.state, __nova.settings
Object.defineProperty(window, '__nova', { value: { state, settings: S, api } });

boot();
