// Storage: Node's built-in SQLite (no native modules, no ORM).
// Conversations, messages and long-term memories with full-text search.
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

let db;

export function openDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  db = new DatabaseSync(path.join(dataDir, 'nova.db'));
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS messages (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      meta TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_conv ON messages(conversation_id, id);

    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      text TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(text, content='memories', content_rowid='id');
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, text) VALUES (new.id, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, text) VALUES ('delete', old.id, old.text);
    END;
  `);
  return db;
}

const parseMeta = (row) => ({ ...row, meta: row.meta ? JSON.parse(row.meta) : null });

// ---------- conversations ----------
export function listConversations() {
  return db.prepare(`
    SELECT c.id, c.title, c.created_at, c.updated_at,
           (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count
    FROM conversations c ORDER BY c.updated_at DESC LIMIT 500`).all();
}

export function createConversation(title = 'New chat') {
  const id = randomUUID();
  const now = Date.now();
  db.prepare('INSERT INTO conversations (id, title, created_at, updated_at) VALUES (?, ?, ?, ?)').run(id, title.slice(0, 120), now, now);
  return { id, title, created_at: now, updated_at: now, message_count: 0 };
}

export function getConversation(id) {
  const conv = db.prepare('SELECT * FROM conversations WHERE id = ?').get(id);
  if (!conv) return null;
  conv.messages = db.prepare('SELECT id, role, content, meta, created_at FROM messages WHERE conversation_id = ? ORDER BY id').all(id).map(parseMeta);
  return conv;
}

export function renameConversation(id, title) {
  const r = db.prepare('UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?').run(String(title).slice(0, 120), Date.now(), id);
  return r.changes > 0;
}

export function deleteConversation(id) {
  return db.prepare('DELETE FROM conversations WHERE id = ?').run(id).changes > 0;
}

export function addMessage(conversationId, { role, content, meta }) {
  if (!['user', 'assistant'].includes(role)) throw new Error('role must be user or assistant');
  const now = Date.now();
  const r = db.prepare('INSERT INTO messages (conversation_id, role, content, meta, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(conversationId, role, String(content ?? ''), meta ? JSON.stringify(meta) : null, now);
  db.prepare('UPDATE conversations SET updated_at = ? WHERE id = ?').run(now, conversationId);
  return { id: Number(r.lastInsertRowid), role, content, meta: meta ?? null, created_at: now };
}

export function deleteMessagesFrom(conversationId, messageId) {
  return db.prepare('DELETE FROM messages WHERE conversation_id = ? AND id >= ?').run(conversationId, messageId).changes;
}

// ---------- memories ----------
export function listMemories() {
  return db.prepare('SELECT id, text, created_at FROM memories ORDER BY id DESC').all();
}

export function addMemory(text) {
  const clean = String(text ?? '').trim().slice(0, 500);
  if (!clean) throw new Error('memory text is empty');
  const dup = db.prepare('SELECT id, text, created_at FROM memories WHERE lower(text) = lower(?)').get(clean);
  if (dup) return { ...dup, duplicate: true };
  const now = Date.now();
  const r = db.prepare('INSERT INTO memories (text, created_at) VALUES (?, ?)').run(clean, now);
  return { id: Number(r.lastInsertRowid), text: clean, created_at: now };
}

export function deleteMemory(id) {
  return db.prepare('DELETE FROM memories WHERE id = ?').run(Number(id)).changes > 0;
}

// Turn free text into a safe FTS5 query: "word"* OR "word"* …
function ftsQuery(q) {
  const words = String(q ?? '').toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  return [...new Set(words)].slice(0, 12).map((w) => `"${w}"*`).join(' OR ');
}

export function searchMemories(q, limit = 8) {
  const query = ftsQuery(q);
  if (!query) return [];
  return db.prepare(`
    SELECT m.id, m.text, m.created_at FROM memories_fts f JOIN memories m ON m.id = f.rowid
    WHERE memories_fts MATCH ? ORDER BY rank LIMIT ?`).all(query, limit);
}

// Memories to inject into the system prompt: recent ones plus ones relevant to the current message.
export function memoryContext(q, max = 16) {
  const relevant = q ? searchMemories(q, 8) : [];
  const recent = db.prepare('SELECT id, text, created_at FROM memories ORDER BY id DESC LIMIT ?').all(max);
  const seen = new Set();
  const out = [];
  for (const m of [...relevant, ...recent]) {
    if (seen.has(m.id)) continue;
    seen.add(m.id);
    out.push(m);
    if (out.length >= max) break;
  }
  return out;
}
