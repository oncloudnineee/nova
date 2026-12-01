// Runs WebLLM inference off the main thread so the UI never stutters while tokens stream.
const version = new URL(self.location.href).searchParams.get('v');
const pending = [];
let handler = null;

self.onmessage = (msg) => (handler ? handler.onmessage(msg) : pending.push(msg));

const webllm = await import(`/vendor/web-llm-${version}.js`);
handler = new webllm.WebWorkerMLCEngineHandler();
for (const msg of pending.splice(0)) handler.onmessage(msg);
