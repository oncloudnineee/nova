// Thin client for the local Nova server.
export const API_HEADERS = { 'content-type': 'application/json', 'x-nova': '1' };

async function req(method, url, body) {
  const r = await fetch(url, { method, headers: API_HEADERS, body: body === undefined ? undefined : JSON.stringify(body) });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(j.error ?? `HTTP ${r.status}`);
  return j;
}

export const api = {
  health: () => req('GET', '/api/health'),
  conversations: () => req('GET', '/api/conversations'),
  createConversation: (title) => req('POST', '/api/conversations', { title }),
  conversation: (id) => req('GET', `/api/conversations/${encodeURIComponent(id)}`),
  renameConversation: (id, title) => req('PATCH', `/api/conversations/${encodeURIComponent(id)}`, { title }),
  deleteConversation: (id) => req('DELETE', `/api/conversations/${encodeURIComponent(id)}`),
  addMessage: (id, msg) => req('POST', `/api/conversations/${encodeURIComponent(id)}/messages`, msg),
  deleteMessagesFrom: (id, mid) => req('DELETE', `/api/conversations/${encodeURIComponent(id)}/messages/${mid}`),
  memories: () => req('GET', '/api/memories'),
  memoryContext: (q) => req('GET', `/api/memories/context?q=${encodeURIComponent(q ?? '')}`),
  addMemory: (text) => req('POST', '/api/memories', { text }),
  deleteMemory: (id) => req('DELETE', `/api/memories/${id}`),
  tool: (name, args) => req('POST', `/api/tools/${encodeURIComponent(name)}`, { args }),
  detectProviders: () => req('GET', '/api/llm/detect'),
};
