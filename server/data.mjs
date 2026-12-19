import express from 'express';
import { DatabaseSync } from 'node:sqlite';

const CONVERSATION_ID = /^[a-f0-9-]{36}$/i;
const MEMORY_ID = /^[a-f0-9-]{36}$/i;
const MAX_MESSAGES = 200;
const MAX_MESSAGE_LENGTH = 20_000;

const parseJson = (value, fallback) => {
  try { return JSON.parse(value); } catch { return fallback; }
};

const sanitizeMessages = (value) => {
  if (!Array.isArray(value) || value.length > MAX_MESSAGES) return null;
  const messages = [];
  for (const message of value) {
    const role = String(message?.role || '');
    const content = String(message?.content || '');
    if (!['user', 'assistant'].includes(role) || !content || content.length > MAX_MESSAGE_LENGTH) return null;
    messages.push({
      role,
      content,
      ...(message?.searchWeb === true ? { searchWeb: true } : {}),
      ...(Array.isArray(message?.sources) ? { sources: message.sources.slice(0, 20) } : {}),
      ...(message?.research && typeof message.research === 'object' ? { research: message.research } : {})
    });
  }
  return messages;
};

const toConversation = (row) => row && ({
  id: row.id,
  title: row.title,
  model: row.model,
  messages: parseJson(row.messages_json, []),
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString()
});

const toMemory = (row) => row && ({
  id: row.id,
  key: row.memory_key,
  value: row.value,
  createdAt: new Date(row.created_at).toISOString(),
  updatedAt: new Date(row.updated_at).toISOString()
});

// Phase 4.3 approved chat memory. Timestamps stay as epoch milliseconds so
// the record round-trips exactly into the in-memory suggestion store (which
// also speaks ms) — no timezone or formatting drift between the two layers.
const toChatMemory = (row) => {
  if (!row) return null;
  const origin = parseJson(row.origin_json, null);
  return {
    id: row.id,
    text: row.text,
    category: row.category,
    explicit: row.explicit === 1,
    ...(origin && typeof origin === 'object' ? { origin } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    approvedAt: row.approved_at
  };
};

const CHAT_MEMORY_TEXT_MAX = 400;
const CHAT_MEMORY_CATEGORY_MAX = 40;

// Shared validation for every write path below — the memory layer validates
// too, but this store never trusts its caller (defense in depth).
const chatMemoryValues = (id, input) => {
  if (!MEMORY_ID.test(String(id || ''))) return { error: 'Invalid memory identifier.' };
  const text = String(input?.text || '').trim();
  if (!text || text.length > CHAT_MEMORY_TEXT_MAX) return { error: 'Memory text must be between 1 and 400 characters.' };
  const category = String(input?.category || '').trim();
  if (!category || category.length > CHAT_MEMORY_CATEGORY_MAX) return { error: 'Invalid memory category.' };
  const approvedAt = Number(input?.approvedAt);
  const createdAt = Number(input?.createdAt ?? approvedAt);
  const updatedAt = Number(input?.updatedAt ?? approvedAt);
  if (![approvedAt, createdAt, updatedAt].every(Number.isFinite)) return { error: 'Invalid memory timestamps.' };
  return {
    text,
    category,
    explicit: input?.explicit === true ? 1 : 0,
    origin: input?.origin && typeof input.origin === 'object' ? JSON.stringify(input.origin).slice(0, 1000) : null,
    createdAt: Math.trunc(createdAt),
    updatedAt: Math.trunc(updatedAt),
    approvedAt: Math.trunc(approvedAt)
  };
};

export const createUserDataStore = ({ dbPath }) => {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversations (
      owner_key TEXT NOT NULL,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      model TEXT,
      messages_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_key, id)
    );
    CREATE INDEX IF NOT EXISTS idx_conversations_owner_updated ON conversations(owner_key, updated_at DESC);
    CREATE TABLE IF NOT EXISTS saved_memory (
      owner_key TEXT NOT NULL,
      id TEXT NOT NULL,
      memory_key TEXT NOT NULL,
      value TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_key, id),
      UNIQUE (owner_key, memory_key)
    );
    CREATE INDEX IF NOT EXISTS idx_saved_memory_owner_updated ON saved_memory(owner_key, updated_at DESC);
    -- Phase 4.3: long-term chat memories (silent capture, no approval step).
    -- ADDITIVE: the legacy saved_memory key/value table above is untouched.
    -- Every row carries its owner in the primary key, so isolation is
    -- enforced by the schema itself; only captured facts ever land here.
    CREATE TABLE IF NOT EXISTS chat_memories (
      owner_key TEXT NOT NULL,
      id TEXT NOT NULL,
      text TEXT NOT NULL,
      category TEXT NOT NULL,
      explicit INTEGER NOT NULL DEFAULT 0,
      origin_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      approved_at INTEGER NOT NULL,
      PRIMARY KEY (owner_key, id)
    );
    CREATE INDEX IF NOT EXISTS idx_chat_memories_owner_approved ON chat_memories(owner_key, approved_at DESC);
    -- Phase 4.3 remediation §3: the DERIVED Memory Summary (one row per
    -- owner). ADDITIVE — no existing table is touched. It holds only what
    -- the generator produced from stored facts plus the user's section
    -- edits; the source_fingerprint column records which facts it was generated
    -- from, so staleness is a local comparison and deleted facts can drop
    -- the row outright (never a stale view of removed content).
    CREATE TABLE IF NOT EXISTS memory_summaries (
      owner_key TEXT PRIMARY KEY,
      summary_json TEXT NOT NULL,
      source_fingerprint TEXT NOT NULL,
      generated_at INTEGER,
      updated_at INTEGER NOT NULL
    );
    -- Phase 4.3 remediation §4: per-owner SETTINGS (cloud-memory consent
    -- today, extensible later). ADDITIVE — no existing table is touched.
    -- "explicit" records whether the value was an explicit user choice:
    -- only an explicit row may override the default, so a legacy/implicit
    -- value can never silently replace what the user actually chose.
    CREATE TABLE IF NOT EXISTS owner_settings (
      owner_key TEXT NOT NULL,
      setting_key TEXT NOT NULL,
      value TEXT NOT NULL,
      explicit INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner_key, setting_key)
    );
  `);

  // Multi-statement writes (e.g. a conflict replacement: delete old + insert
  // new) must be atomic: either both land or neither does.
  const inTransaction = (fn) => {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      throw error;
    }
  };

  const statements = {
    listConversations: db.prepare('SELECT * FROM conversations WHERE owner_key = ? ORDER BY updated_at DESC LIMIT 100'),
    getConversation: db.prepare('SELECT * FROM conversations WHERE owner_key = ? AND id = ?'),
    insertConversation: db.prepare('INSERT INTO conversations (owner_key, id, title, model, messages_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    updateConversation: db.prepare('UPDATE conversations SET title = ?, model = ?, messages_json = ?, updated_at = ? WHERE owner_key = ? AND id = ?'),
    deleteConversation: db.prepare('DELETE FROM conversations WHERE owner_key = ? AND id = ?'),
    deleteConversations: db.prepare('DELETE FROM conversations WHERE owner_key = ?'),
    listMemory: db.prepare('SELECT * FROM saved_memory WHERE owner_key = ? ORDER BY updated_at DESC LIMIT 200'),
    getMemory: db.prepare('SELECT * FROM saved_memory WHERE owner_key = ? AND id = ?'),
    insertMemory: db.prepare('INSERT INTO saved_memory (owner_key, id, memory_key, value, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)'),
    updateMemory: db.prepare('UPDATE saved_memory SET memory_key = ?, value = ?, updated_at = ? WHERE owner_key = ? AND id = ?'),
    deleteMemory: db.prepare('DELETE FROM saved_memory WHERE owner_key = ? AND id = ?'),
    listChatMemories: db.prepare('SELECT * FROM chat_memories WHERE owner_key = ? ORDER BY approved_at DESC LIMIT 500'),
    getChatMemory: db.prepare('SELECT * FROM chat_memories WHERE owner_key = ? AND id = ?'),
    insertChatMemory: db.prepare('INSERT INTO chat_memories (owner_key, id, text, category, explicit, origin_json, created_at, updated_at, approved_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)'),
    updateChatMemory: db.prepare('UPDATE chat_memories SET text = ?, category = ?, updated_at = ? WHERE owner_key = ? AND id = ?'),
    deleteChatMemory: db.prepare('DELETE FROM chat_memories WHERE owner_key = ? AND id = ?'),
    deleteAllChatMemories: db.prepare('DELETE FROM chat_memories WHERE owner_key = ?'),
    getMemorySummary: db.prepare('SELECT * FROM memory_summaries WHERE owner_key = ?'),
    upsertMemorySummary: db.prepare('INSERT INTO memory_summaries (owner_key, summary_json, source_fingerprint, generated_at, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_key) DO UPDATE SET summary_json = excluded.summary_json, source_fingerprint = excluded.source_fingerprint, generated_at = excluded.generated_at, updated_at = excluded.updated_at'),
    deleteMemorySummary: db.prepare('DELETE FROM memory_summaries WHERE owner_key = ?'),
    getSetting: db.prepare('SELECT * FROM owner_settings WHERE owner_key = ? AND setting_key = ?'),
    upsertSetting: db.prepare('INSERT INTO owner_settings (owner_key, setting_key, value, explicit, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(owner_key, setting_key) DO UPDATE SET value = excluded.value, explicit = excluded.explicit, updated_at = excluded.updated_at')
  };

  return {
    listConversations: (ownerKey) => statements.listConversations.all(ownerKey).map(toConversation),
    getConversation: (ownerKey, id) => toConversation(statements.getConversation.get(ownerKey, id)),
    saveConversation(ownerKey, input, { mustExist = false } = {}) {
      const id = String(input?.id || '');
      const title = String(input?.title || '').trim().slice(0, 120);
      const model = String(input?.model || '').trim().slice(0, 160) || null;
      const messages = sanitizeMessages(input?.messages);
      if (!CONVERSATION_ID.test(id) || !title || !messages?.length) return { ok: false, error: 'Invalid conversation data.' };
      const existing = this.getConversation(ownerKey, id);
      if (mustExist && !existing) return { ok: false, missing: true };
      const timestamp = Date.now();
      if (existing) statements.updateConversation.run(title, model, JSON.stringify(messages), timestamp, ownerKey, id);
      else statements.insertConversation.run(ownerKey, id, title, model, JSON.stringify(messages), timestamp, timestamp);
      return { ok: true, conversation: this.getConversation(ownerKey, id) };
    },
    deleteConversation: (ownerKey, id) => statements.deleteConversation.run(ownerKey, id).changes > 0,
    deleteConversations: (ownerKey) => statements.deleteConversations.run(ownerKey).changes,
    listMemory: (ownerKey) => statements.listMemory.all(ownerKey).map(toMemory),
    getMemory: (ownerKey, id) => toMemory(statements.getMemory.get(ownerKey, id)),
    saveMemory(ownerKey, input, { mustExist = false } = {}) {
      const id = String(input?.id || '');
      const key = String(input?.key || '').trim().slice(0, 120);
      const value = String(input?.value || '').trim().slice(0, 10_000);
      if (!MEMORY_ID.test(id) || !key || !value) return { ok: false, error: 'Invalid memory data.' };
      const existing = this.getMemory(ownerKey, id);
      if (mustExist && !existing) return { ok: false, missing: true };
      const timestamp = Date.now();
      try {
        if (existing) statements.updateMemory.run(key, value, timestamp, ownerKey, id);
        else statements.insertMemory.run(ownerKey, id, key, value, timestamp, timestamp);
      } catch (error) {
        if (/UNIQUE/i.test(String(error?.message))) return { ok: false, error: 'A memory with that key already exists.' };
        throw error;
      }
      return { ok: true, memory: this.getMemory(ownerKey, id) };
    },
    deleteMemory: (ownerKey, id) => statements.deleteMemory.run(ownerKey, id).changes > 0,

    // --- Phase 4.3: approved chat memories (persistent, owner-scoped) ------
    // Every statement is parameterized with owner_key FIRST: a read, edit or
    // delete for the wrong owner simply matches zero rows (404 upstream), so
    // one user can never touch another's memories even with a known id.
    listChatMemories: (ownerKey) => statements.listChatMemories.all(ownerKey).map(toChatMemory),
    getChatMemory: (ownerKey, id) => toChatMemory(statements.getChatMemory.get(ownerKey, id)),
    insertChatMemory(ownerKey, input) {
      const values = chatMemoryValues(input?.id, input);
      if (values.error) return { ok: false, error: values.error };
      try {
        statements.insertChatMemory.run(ownerKey, input.id, values.text, values.category, values.explicit, values.origin, values.createdAt, values.updatedAt, values.approvedAt);
      } catch (error) {
        if (/UNIQUE/i.test(String(error?.message))) return { ok: false, error: 'That memory already exists.' };
        throw error;
      }
      return { ok: true };
    },
    updateChatMemory(ownerKey, id, patch) {
      const existing = statements.getChatMemory.get(ownerKey, id);
      if (!existing) return { missing: true };
      const values = chatMemoryValues(id, {
        text: patch?.text ?? existing.text,
        category: patch?.category ?? existing.category,
        approvedAt: existing.approved_at,
        createdAt: existing.created_at,
        updatedAt: patch?.updatedAt ?? Date.now(),
        explicit: existing.explicit === 1,
        origin: parseJson(existing.origin_json, null)
      });
      if (values.error) return { ok: false, error: values.error };
      statements.updateChatMemory.run(values.text, values.category, values.updatedAt, ownerKey, id);
      return { ok: true };
    },
    deleteChatMemory: (ownerKey, id) => statements.deleteChatMemory.run(ownerKey, id).changes > 0,
    // Clear ALL long-term memories for one owner (Settings → "Clear all").
    // Conversations are a SEPARATE table and are never touched here.
    deleteAllChatMemories: (ownerKey) => statements.deleteAllChatMemories.run(ownerKey).changes,
    // Conflict replacement (Phase 4.3 §7): the old row and the new one land
    // together or not at all — an interrupted write can never leave the user
    // with zero memories after approving an update.
    replaceChatMemory(ownerKey, oldId, input) {
      const values = chatMemoryValues(input?.id, input);
      if (values.error) return { ok: false, error: values.error };
      if (!statements.getChatMemory.get(ownerKey, oldId)) return { missing: true };
      return inTransaction(() => {
        statements.deleteChatMemory.run(ownerKey, oldId);
        statements.insertChatMemory.run(ownerKey, input.id, values.text, values.category, values.explicit, values.origin, values.createdAt, values.updatedAt, values.approvedAt);
        return { ok: true };
      });
    },
    // --- Phase 4.3 remediation §3: derived Memory Summary -------------------
    // One row per owner, written by server/memorySummary.mjs. The payload is
    // JSON (sections + user overrides); the fingerprint column is what the
    // service compares against the CURRENT facts to decide staleness.
    getMemorySummary(ownerKey) {
      if (!ownerKey) return null;
      const row = statements.getMemorySummary.get(String(ownerKey));
      if (!row) return null;
      const summary = parseJson(row.summary_json, null);
      if (!summary || typeof summary !== 'object') return null;
      return {
        sections: Array.isArray(summary.sections) ? summary.sections : [],
        overrides: summary.overrides && typeof summary.overrides === 'object' ? summary.overrides : {},
        sourceFingerprint: row.source_fingerprint,
        generatedAt: row.generated_at ?? null,
        updatedAt: row.updated_at
      };
    },
    saveMemorySummary(ownerKey, summary) {
      if (!ownerKey) return { ok: false, error: 'A session is required to save a summary.' };
      const sections = Array.isArray(summary?.sections) ? summary.sections : [];
      const overrides = summary?.overrides && typeof summary.overrides === 'object' ? summary.overrides : {};
      const fingerprint = String(summary?.sourceFingerprint || '');
      if (!fingerprint) return { ok: false, error: 'Invalid summary data.' };
      const payload = JSON.stringify({ sections, overrides });
      if (payload.length > 100_000) return { ok: false, error: 'Summary is too large.' };
      const generatedAt = summary?.generatedAt === null || summary?.generatedAt === undefined ? null : Math.trunc(Number(summary.generatedAt));
      const updatedAt = Math.trunc(Number(summary?.updatedAt ?? Date.now()));
      if (generatedAt !== null && !Number.isFinite(generatedAt)) return { ok: false, error: 'Invalid summary timestamps.' };
      if (!Number.isFinite(updatedAt)) return { ok: false, error: 'Invalid summary timestamps.' };
      statements.upsertMemorySummary.run(String(ownerKey), payload, fingerprint, generatedAt, updatedAt);
      return { ok: true };
    },
    deleteMemorySummary: (ownerKey) => {
      if (!ownerKey) return false;
      return statements.deleteMemorySummary.run(String(ownerKey)).changes > 0;
    },

    // --- Phase 4.3 remediation §4: per-owner settings -----------------------
    // One row per (owner, key) in the SAME database. `value` is stored as
    // JSON so any JSON-safe value round-trips; `explicit` distinguishes a
    // real user choice from an inferred one (only explicit rows may override
    // a default). Reads are owner-scoped by the primary key itself.
    getSetting(ownerKey, key) {
      const settingKey = String(key || '').trim();
      if (!ownerKey || !settingKey || settingKey.length > 64) return null;
      const row = statements.getSetting.get(String(ownerKey), settingKey);
      if (!row) return null;
      return {
        key: row.setting_key,
        value: parseJson(row.value, null),
        explicit: row.explicit === 1,
        updatedAt: row.updated_at
      };
    },
    setSetting(ownerKey, key, input) {
      const settingKey = String(key || '').trim();
      if (!ownerKey) return { ok: false, error: 'A session is required to save this setting.' };
      if (!settingKey || settingKey.length > 64 || !/^[A-Za-z0-9_.:-]+$/.test(settingKey)) {
        return { ok: false, error: 'Invalid setting name.' };
      }
      let serialized;
      try {
        serialized = JSON.stringify(input?.value ?? null);
      } catch {
        return { ok: false, error: 'Invalid setting value.' };
      }
      if (serialized === undefined || serialized.length > 1000) return { ok: false, error: 'Invalid setting value.' };
      const explicit = input?.explicit === false ? 0 : 1;
      statements.upsertSetting.run(String(ownerKey), settingKey, serialized, explicit, Date.now());
      return { ok: true };
    },

    close: () => db.close()
  };
};

export const createUserDataRouter = ({ store, ensureOwner }) => {
  const router = express.Router();
  const owner = (request, response) => ensureOwner(request, response);
  const conversationId = (request, response) => {
    const id = String(request.params.id || '');
    if (!CONVERSATION_ID.test(id)) {
      response.status(400).json({ error: 'Invalid conversation identifier.' });
      return null;
    }
    return id;
  };
  const memoryId = (request, response) => {
    const id = String(request.params.id || '');
    if (!MEMORY_ID.test(id)) {
      response.status(400).json({ error: 'Invalid memory identifier.' });
      return null;
    }
    return id;
  };

  router.get('/conversations', (request, response) => response.json({ conversations: store.listConversations(owner(request, response)) }));
  router.post('/conversations', (request, response) => {
    const result = store.saveConversation(owner(request, response), request.body);
    return result.ok ? response.status(201).json({ conversation: result.conversation }) : response.status(400).json({ error: result.error });
  });
  router.put('/conversations/:id', (request, response) => {
    const id = conversationId(request, response);
    if (!id) return undefined;
    const result = store.saveConversation(owner(request, response), { ...request.body, id }, { mustExist: true });
    if (result.missing) return response.status(404).json({ error: 'Conversation not found.' });
    return result.ok ? response.json({ conversation: result.conversation }) : response.status(400).json({ error: result.error });
  });
  router.delete('/conversations/:id', (request, response) => {
    const id = conversationId(request, response);
    if (!id) return undefined;
    return store.deleteConversation(owner(request, response), id) ? response.json({ ok: true }) : response.status(404).json({ error: 'Conversation not found.' });
  });
  router.delete('/conversations', (request, response) => response.json({ deleted: store.deleteConversations(owner(request, response)) }));

  router.get('/memory', (request, response) => response.json({ memories: store.listMemory(owner(request, response)) }));
  router.post('/memory', (request, response) => {
    const result = store.saveMemory(owner(request, response), request.body);
    return result.ok ? response.status(201).json({ memory: result.memory }) : response.status(400).json({ error: result.error });
  });
  router.put('/memory/:id', (request, response) => {
    const id = memoryId(request, response);
    if (!id) return undefined;
    const result = store.saveMemory(owner(request, response), { ...request.body, id }, { mustExist: true });
    if (result.missing) return response.status(404).json({ error: 'Memory not found.' });
    return result.ok ? response.json({ memory: result.memory }) : response.status(400).json({ error: result.error });
  });
  router.delete('/memory/:id', (request, response) => {
    const id = memoryId(request, response);
    if (!id) return undefined;
    return store.deleteMemory(owner(request, response), id) ? response.json({ ok: true }) : response.status(404).json({ error: 'Memory not found.' });
  });

  return router;
};
