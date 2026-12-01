# Nova

A private AI assistant that runs on your own computer: in the spirit of OpenJarvis, but with a one-command setup.

- **Runs on your GPU, in the browser.** Models load through WebGPU (WebLLM), download once, then work offline. No Python, Rust, C++ Build Tools or Ollama required.
- **Or use any server.** Ollama, LM Studio, llama.cpp, or a cloud API (OpenAI, Groq, OpenRouter) through one OpenAI-compatible setting.
- **Real tools.** Web search, page reading, Wikipedia, live weather, an exact calculator, clock, timers, system status, long-term memory.
- **Voice.** Talk to it, and hear replies sentence by sentence while they're still being written. Optional hands-free mode.
- **Small and fast.** Node built-ins only on the server (HTTP, SQLite, fetch). Four npm packages total: the WebLLM engine and three self-hosted fonts.

## Run it

Needs [Node.js](https://nodejs.org) 22.13 or newer.

**Windows:** double-click `start.cmd`.

**Any OS:**

```bash
npm install
npm start          # then open http://localhost:7777
```

Open it in **Chrome or Edge** (WebGPU). The first time, pick a model and click **Download and start**. After that it loads from disk in seconds.

### Make it fast on a laptop with two GPUs

Browsers on Windows usually pick the integrated GPU. To use your NVIDIA/AMD card, go to **Windows Settings › System › Display › Graphics**, add `chrome.exe` or `msedge.exe`, set it to **High performance**, then restart the browser. Nova shows which GPU it's using in Settings.

### Which model?

| Model | GPU memory | Notes |
|---|---|---|
| Qwen3 4B (default) | ~3.4 GB | Best balance; reliable with tools |
| Qwen3 8B | ~5.6 GB | Smartest pick for an 8 GB GPU |
| Qwen3 1.7B | ~2.0 GB | Fast on integrated graphics |

Turn on **Think** in the message box for step-by-step reasoning (Qwen3 models).

## How it works

```
browser (public/)                               server.mjs (Node built-ins only)
├─ app.js      UI, chat flow, settings          ├─ static files, ETag caching, strict CSP
├─ agent.js    prompt → stream → tool calls     ├─ /api/conversations, /api/memories  → SQLite (node:sqlite, FTS5)
├─ engine.js   WebGPU worker | OpenAI proxy     ├─ /api/tools/*  search, pages, weather, wiki, system
├─ tools.js    tool registry + calculator       └─ /api/llm/*    proxy to Ollama / LM Studio / cloud
├─ voice.js    speech in/out
└─ orb.js      the breathing circle
```

- **Inference runs in a Web Worker**, so the interface stays smooth while tokens stream.
- **Tool calls use the Hermes / Qwen `<tool_call>` format** that these models were trained on. That works with every engine, even ones without native function calling.
- **Obvious commands skip the guesswork.** "Remember that…", "weather in…", "set a 5 minute timer" and plain maths run their tool directly, so small models can't pretend they did it.
- **The prompt stays stable within a day** (date, not time; memories in a fixed order), so the engine reuses its cache between turns. In testing, the first token on a follow-up came about 5× sooner.
- **Safety:** the server only listens on `127.0.0.1`, rejects foreign `Host` and `Origin` headers, requires a custom header for writes, and refuses to fetch private-network addresses.

Data (chats, memories) lives in `data/nova.db`. Delete that folder to start fresh. Downloaded models live in the browser's cache; remove them from Settings.

## Settings worth knowing

- **Engine:** On this device (WebGPU) or Server or API.
- **Personal:** your name, the assistant's name, custom instructions.
- **Tools:** switch any tool off.
- **Appearance:** System, Light or Dark; turn the orb animation off.

Shortcuts: `Alt+N` new chat · `Alt+M` talk · `/` focus the message box · `Esc` stop.
