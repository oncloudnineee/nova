// Inference engines with one interface:
//   load(model, opts) · stream(messages, opts) → async iterator of {content, reasoning, usage} · stop() · unload()
import { API_HEADERS } from './api.js';

export const CURATED_MODELS = [
  { id: 'Qwen3-4B-q4f16_1-MLC', label: 'Qwen3 4B', note: 'Recommended: smart, quick, good with tools', think: true },
  { id: 'Qwen3-8B-q4f16_1-MLC', label: 'Qwen3 8B', note: 'Smartest pick for an 8 GB GPU', think: true },
  { id: 'Qwen3.5-4B-q4f16_1-MLC', label: 'Qwen3.5 4B', note: 'Newest Qwen generation', think: true },
  { id: 'Qwen3.5-9B-q4f16_1-MLC', label: 'Qwen3.5 9B', note: 'Highest quality; needs a strong GPU', think: true },
  { id: 'Qwen3-1.7B-q4f16_1-MLC', label: 'Qwen3 1.7B', note: 'Very fast, lighter reasoning', think: true },
  { id: 'Qwen3.5-2B-q4f16_1-MLC', label: 'Qwen3.5 2B', note: 'Fast and capable', think: true },
  { id: 'Hermes-3-Llama-3.1-8B-q4f16_1-MLC', label: 'Hermes 3 8B', note: 'Strong at tool use' },
  { id: 'Llama-3.2-3B-Instruct-q4f16_1-MLC', label: 'Llama 3.2 3B', note: 'Balanced all-rounder' },
  { id: 'gemma-4-E2B-it-q4f16_1-MLC', label: 'Gemma 4 E2B', note: 'Efficient Google model' },
  { id: 'Qwen3-0.6B-q4f16_1-MLC', label: 'Qwen3 0.6B', note: 'Tiny download, for quick tests', think: true },
];

export const PROVIDER_PRESETS = [
  { id: 'ollama', name: 'Ollama', baseUrl: 'http://127.0.0.1:11434/v1', local: true },
  { id: 'lmstudio', name: 'LM Studio', baseUrl: 'http://127.0.0.1:1234/v1', local: true },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', key: true },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', key: true },
  { id: 'openrouter', name: 'OpenRouter', baseUrl: 'https://openrouter.ai/api/v1', key: true },
  { id: 'custom', name: 'Custom (OpenAI-compatible)', baseUrl: '', key: true },
];

export const prettyModel = (id) =>
  CURATED_MODELS.find((m) => m.id === id)?.label ?? String(id ?? '').replace(/-q\d+f\d+_\d+-MLC.*$/, '').replace(/-Instruct|-it$/i, '').replace(/[-_]/g, ' ');

// ---------- WebGPU (in-browser, private, offline after first download) ----------
export class WebGPUEngine {
  kind = 'webgpu';
  engine = null;
  worker = null;
  modelId = null;

  constructor(version) { this.version = version; }

  lib() { return (this._lib ??= import(`/vendor/web-llm-${this.version}.js`)); }

  async modelInfo() {
    const { prebuiltAppConfig } = await this.lib();
    return prebuiltAppConfig.model_list;
  }

  async isCached(modelId) {
    try { return await (await this.lib()).hasModelInCache(modelId); } catch { return false; }
  }

  async deleteCached(modelId) {
    if (this.modelId === modelId) await this.unload();
    await (await this.lib()).deleteModelAllInfoInCache(modelId);
  }

  async load(modelId, { contextWindow = 4096, onProgress } = {}) {
    const webllm = await this.lib();
    const chatOpts = { context_window_size: contextWindow };
    if (!this.engine) {
      this.worker = new Worker(`/js/llm-worker.js?v=${this.version}`, { type: 'module', name: 'nova-llm' });
      this.engine = await webllm.CreateWebWorkerMLCEngine(this.worker, modelId, { initProgressCallback: onProgress }, chatOpts);
    } else {
      this.engine.setInitProgressCallback(onProgress);
      await this.engine.reload(modelId, chatOpts);
    }
    this.modelId = modelId;
  }

  async *stream(messages, { temperature = 0.6, maxTokens = 1536, think = false, stop } = {}) {
    const req = { messages, stream: true, stream_options: { include_usage: true }, temperature, max_tokens: maxTokens };
    if (stop?.length) req.stop = stop;
    if (/qwen3/i.test(this.modelId)) req.extra_body = { enable_thinking: !!think };
    const chunks = await this.engine.chat.completions.create(req);
    for await (const ch of chunks) {
      yield { content: ch.choices?.[0]?.delta?.content ?? '', reasoning: '', usage: ch.usage ?? null };
    }
  }

  stop() { this.engine?.interruptGenerate(); }

  async unload() {
    try { await this.engine?.unload(); } catch { /* already gone */ }
    this.worker?.terminate();
    this.engine = null;
    this.worker = null;
    this.modelId = null;
  }
}

// ---------- Any OpenAI-compatible server (Ollama, LM Studio, cloud APIs) via the local proxy ----------
export class RemoteEngine {
  kind = 'remote';
  modelId = null;
  ctrl = null;

  constructor({ baseUrl, apiKey }) { this.baseUrl = baseUrl; this.apiKey = apiKey; }

  async listModels() {
    const r = await fetch('/api/llm/models', { method: 'POST', headers: API_HEADERS, body: JSON.stringify({ baseUrl: this.baseUrl, apiKey: this.apiKey }) });
    const j = await r.json();
    if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
    return j;
  }

  async load(modelId) {
    if (!this.baseUrl) throw new Error('Set a server URL in Settings first');
    if (!modelId) throw new Error('Pick a model in Settings first');
    this.modelId = modelId;
  }

  async *stream(messages, { temperature = 0.6, maxTokens = 1536, stop } = {}) {
    this.ctrl = new AbortController();
    const body = { model: this.modelId, messages, temperature, max_tokens: maxTokens };
    if (stop?.length) body.stop = stop;
    let r;
    try {
      r = await fetch('/api/llm/chat', { method: 'POST', headers: API_HEADERS, body: JSON.stringify({ baseUrl: this.baseUrl, apiKey: this.apiKey, body }), signal: this.ctrl.signal });
    } catch (e) {
      if (e.name === 'AbortError') return;
      throw e;
    }
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error ?? `HTTP ${r.status}`);
    const reader = r.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += value;
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith('data:')) continue;
          const data = line.slice(5).trim();
          if (data === '[DONE]') return;
          let j;
          try { j = JSON.parse(data); } catch { continue; }
          if (j.error) throw new Error(j.error.message ?? String(j.error));
          const d = j.choices?.[0]?.delta ?? {};
          yield { content: d.content ?? '', reasoning: d.reasoning_content ?? d.reasoning ?? '', usage: j.usage ?? null };
        }
      }
    } catch (e) {
      if (e.name !== 'AbortError') throw e;
    }
  }

  stop() { this.ctrl?.abort(); }
  async unload() { this.stop(); this.modelId = null; }
}

export async function gpuInfo() {
  if (!('gpu' in navigator)) return null;
  try {
    const a = await navigator.gpu.requestAdapter();
    if (!a) return null;
    const info = a.info ?? {};
    const vendor = (info.vendor || '').toLowerCase();
    return {
      vendor,
      name: [info.vendor, info.architecture || info.description].filter(Boolean).join(' ').replace(/\b\w/g, (c) => c.toUpperCase()) || 'WebGPU adapter',
      integrated: vendor === 'intel' || /integrated|uhd|iris|radeon\(tm\) graphics/i.test(info.description || ''),
      f16: a.features.has('shader-f16'),
    };
  } catch { return null; }
}
