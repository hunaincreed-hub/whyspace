// Hybrid Memory System (Phase 4.2 + 4.3 remediation) — tests for the shared,
// provider-agnostic intelligence layer: candidate detection,
// sensitive-information safeguards, explicit/ambiguous instruction handling,
// the owner-scoped store (SILENT capture: dedupe, secret scan, latest-wins
// conflict replacement, write-through persistence), the management REST
// surface, and the Phase 4.3 persistence/retrieval/management layer:
// SQLite-backed facts that survive a restart, relevance-limited
// cross-conversation recall, owner isolation, cloud-consent gating, the
// derived Memory Summary, and provider independence of the shared layer.
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import {
  MEMORY_CATEGORIES,
  MAX_CANDIDATES_PER_TURN,
  CLOUD_CONSENT_SETTING,
  scanSensitive,
  detectMemoryCandidates,
  buildMemoryInstructions,
  createMemoryStore,
  validateMemoryText,
  validateMemoryCategory,
  findConflictingMemory,
  resolveCloudConsent,
  selectRelevantMemories,
  buildMemoryContext,
  shouldIncludeMemories
} from './memory.mjs';
import { createMemoryRouter } from './memoryRoutes.mjs';
import { createUserDataStore } from './data.mjs';

// --- Detection: useful candidates -------------------------------------------

test('detects a preference from a strong implicit signal', () => {
  const detection = detectMemoryCandidates('I prefer dark mode over light mode');
  assert.equal(detection.candidates.length, 1);
  assert.equal(detection.candidates[0].category, 'preference');
  assert.equal(detection.candidates[0].explicit, false);
  assert.equal(detection.blockedSensitive, null);
});

test('detects goals, projects, decisions and knowledge signals', () => {
  const cases = [
    ['My goal is to finish the thesis by June', 'goal'],
    ['I am currently building a personal website', 'project'],
    ['I decided to use PostgreSQL for storage', 'decision'],
    ['For future reference, the deploy command is npm run build', 'knowledge']
  ];
  for (const [prompt, category] of cases) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.candidates.length, 1, `expected candidate for: ${prompt}`);
    assert.equal(detection.candidates[0].category, category);
  }
});

test('filters irrelevant information — no candidate for ordinary chat', () => {
  const noise = [
    "What's the capital of France?",
    'Thanks, that helped a lot!',
    'Explain how recursion works in simple terms.',
    'I like how you explained that',        // praise, not a preference
    'Do you remember?',                      // question, not an instruction
    'Can you summarize the previous answer?',
    'Save the file when you are done'        // "save" without this/that
  ];
  for (const prompt of noise) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.candidates.length, 0, `unexpected candidate for: ${prompt}`);
    assert.equal(detection.explicit.explicit, false, `unexpected explicit flag for: ${prompt}`);
  }
});

test('a question never becomes an implicit candidate', () => {
  const detection = detectMemoryCandidates('Do I prefer dark mode?');
  assert.equal(detection.candidates.length, 0);
});

// --- Detection: explicit instructions ---------------------------------------

test('clear "Remember that …" is explicit authorization with the user wording kept', () => {
  const detection = detectMemoryCandidates('Remember that I prefer tabs over spaces');
  assert.equal(detection.explicit.explicit, true);
  assert.equal(detection.explicit.ambiguous, false);
  assert.equal(detection.candidates.length, 1);
  assert.equal(detection.candidates[0].explicit, true);
  assert.equal(detection.candidates[0].text, 'I prefer tabs over spaces');
  assert.equal(detection.candidates[0].category, 'preference');
});

test('all recognized command forms produce explicit detection', () => {
  const forms = [
    'Save this preference: I start work at 9am',
    'Keep this in mind: the repo lives on the main branch',
    "Don't forget I use a Mac",
    'Make a note of the staging URL is stage.example.com',
    'Remember the office wifi password changes monthly' // no secret value present
  ];
  for (const prompt of forms) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.explicit.explicit, true, `not explicit: ${prompt}`);
    assert.equal(detection.candidates.length, 1, `no candidate: ${prompt}`);
    assert.equal(detection.candidates[0].explicit, true);
  }
});

test('ambiguous memory instructions are flagged with NO guessed candidate', () => {
  const ambiguous = [
    'Remember this.',
    'Remember',
    'Keep this in mind.',
    'Remember what I just said.',
    'Save this preference.'
  ];
  for (const prompt of ambiguous) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.explicit.explicit, true, `not explicit: ${prompt}`);
    assert.equal(detection.explicit.ambiguous, true, `not ambiguous: ${prompt}`);
    assert.equal(detection.candidates.length, 0, `guessed a candidate for: ${prompt}`);
    assert.ok(buildMemoryInstructions(detection).includes('unclear'), `no clarification instruction for: ${prompt}`);
  }
});

test('"do you remember" with a non-filler prefix is not an instruction', () => {
  const detection = detectMemoryCandidates('do you remember the earlier answer?');
  assert.equal(detection.explicit.explicit, false);
  assert.equal(detection.candidates.length, 0);
});

// --- Detection: sensitive-information safeguards ------------------------------

test('secrets block every candidate, even inside an explicit command', () => {
  const cases = [
    'Remember my password is hunter2hunter2',
    'Save this: my api key is sk-proj-abc123def456ghi789',
    'Keep this in mind: token=ghp_abcdefghijklmnopqrstuvwxyz123456',
    'Remember that the bearer token is abcdefghijklmnop1234567890',
    'My secret is: gsk_abcdefghijklmnopqrstuvwx'
  ];
  for (const prompt of cases) {
    const detection = detectMemoryCandidates(prompt);
    assert.ok(detection.blockedSensitive, `not blocked: ${prompt}`);
    assert.equal(detection.candidates.length, 0, `candidate staged for: ${prompt}`);
  }
});

test('the decline instruction is produced only for explicit + secret', () => {
  const blocked = detectMemoryCandidates('Remember my password is hunter2');
  const instructions = buildMemoryInstructions(blocked);
  assert.ok(instructions.includes('decline'));
  assert.ok(instructions.includes('secret'));
  // A secret in ordinary chat (no remember command) needs no special model
  // behavior — the answer just proceeds and nothing is staged.
  const passive = detectMemoryCandidates('what does an API key do? mine is sk-abc123def456ghi789');
  assert.ok(passive.blockedSensitive);
  assert.equal(buildMemoryInstructions(passive), '');
});

// Fixtures below are synthetic test data, not real credentials:
// AKIAIOSFODNN7EXAMPLE is the AWS documentation's published example key.
test('scanSensitive recognizes common credential formats and nothing benign', () => {
  assert.ok(scanSensitive('-----BEGIN PRIVATE KEY-----'));
  assert.ok(scanSensitive('AIzaSyA1b2C3d4E5f6G7h8I9j0K1l2M3n4o5p6q7r'));
  assert.ok(scanSensitive('xoxb-1234567890-abcdef'));
  assert.ok(scanSensitive('AKIAIOSFODNN7EXAMPLE'));
  assert.ok(scanSensitive('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdef123456'));
  assert.equal(scanSensitive('I prefer dark mode'), null);
  assert.equal(scanSensitive('the password reset page is at example.com/reset'), null);
  assert.equal(scanSensitive('what is a JWT anyway?'), null);
});

// --- Model-facing instructions ------------------------------------------------

test('implicit-only turns add no model instructions (chip-only, non-intrusive)', () => {
  assert.equal(buildMemoryInstructions(detectMemoryCandidates('I prefer dark mode')), '');
  assert.equal(buildMemoryInstructions(detectMemoryCandidates('hello')), '');
});

test('clear explicit turns get an honest acknowledgment instruction', () => {
  const instructions = buildMemoryInstructions(detectMemoryCandidates('Remember that I prefer dark mode'));
  assert.ok(instructions.includes('Acknowledge'));
  // The command itself is the authorization: the app already saved it, so
  // the model may say so (it must never invent memory content of its own).
  assert.ok(instructions.includes('has saved it as a memory'));
});

// --- Staging store ------------------------------------------------------------

// --- Silent capture store (Phase 4.3 §1 + §2) --------------------------------
// Facts are captured at the success point of a turn with NO staging layer:
// no pending list, no approve/reject, no card in chat — the store's whole
// surface is capture → list → edit → delete → clear.

const staged = (text, extra = {}) => ({ text, category: 'knowledge', explicit: false, reason: 'test', ...extra });

test('capture stores a fact immediately: no pending list, no approval step', () => {
  const store = createMemoryStore();
  const stored = store.capture('g:alice', [staged('I prefer dark mode', { category: 'preference' })]);
  assert.equal(stored.length, 1);
  assert.ok(stored[0].id);
  assert.ok(stored[0].approvedAt, 'a captured fact is complete from the start');
  const list = store.listApproved('g:alice');
  assert.equal(list.length, 1);
  assert.equal(list[0].text, 'I prefer dark mode');
  assert.equal(list[0].category, 'preference');
  // The staging/approval surface is GONE: nothing can be listed, staged,
  // approved or rejected any more (Phase 4.3 §1).
  for (const removed of ['stage', 'commit', 'approve', 'reject', 'list']) {
    assert.equal(store[removed], undefined, `store.${removed} must no longer exist`);
  }
});

test('silent capture: an ordinary turn needs no user action and no model chatter', () => {
  const store = createMemoryStore();
  const detection = detectMemoryCandidates('I prefer dark mode over light mode');
  const stored = store.capture('g:alice', detection.candidates);
  assert.equal(stored.length, 1, 'implicit candidates are captured silently');
  assert.equal(stored[0].explicit, false);
  assert.equal(store.listApproved('g:alice').length, 1);
  // Implicit capture needs no model cooperation: no instruction text, so
  // nothing about memory is ever spoken in the conversation (§1).
  assert.equal(buildMemoryInstructions(detection), '');
});

test('user isolation: one owner never sees or edits another owner\'s facts', () => {
  const store = createMemoryStore();
  const [fact] = store.capture('g:alice', [staged('Alice private note')]);
  assert.equal(store.listApproved('g:bob').length, 0);
  assert.equal(store.updateApproved('g:bob', fact.id, { text: 'hijacked' }).missing, true);
  assert.equal(store.deleteApproved('g:bob', fact.id), false);
  assert.equal(store.listApproved('g:alice').length, 1, 'the foreign attempts changed nothing');
  assert.equal(store.updateApproved('g:alice', fact.id, { text: 'Alice updated note' }).ok, true);
});

test('capture dedupes identical text and never stores it twice', () => {
  const store = createMemoryStore();
  const first = store.capture('g:alice', [staged('I prefer dark mode')]);
  const again = store.capture('g:alice', [staged('  i prefer dark mode  ')]);
  assert.equal(first.length, 1);
  assert.equal(again.length, 0, 'identical text is dropped');
  assert.equal(store.listApproved('g:alice').length, 1);
  const upper = store.capture('g:alice', [{ text: 'I PREFER DARK MODE', category: 'preference', reason: 'dup' }]);
  assert.equal(upper.length, 0, 'dedupe is case- and whitespace-insensitive');
  assert.equal(store.listApproved('g:alice').length, 1);
});

test('capture drops secrets again as defense in depth', () => {
  const store = createMemoryStore();
  const forged = store.capture('g:alice', [
    { text: 'api_key: sk-abc123def456ghi789', category: 'knowledge', reason: 'test' },
    { text: 'my token is gsk_abcdefghijklmnopqrstuvwx', category: 'knowledge', reason: 'test' },
    { text: 'password is hunter2', category: 'knowledge', reason: 'test' }
  ]);
  assert.equal(forged.length, 0, 'a secret is never stored, whatever the caller says');
  assert.equal(store.listApproved('g:alice').length, 0);
});

test('one turn is capped at MAX_CANDIDATES_PER_TURN; bad input stores nothing', () => {
  const store = createMemoryStore();
  // Eight DISTINCT durable facts (distinct preferences do not conflict, so
  // each one inserts; only the per-turn cap limits what is stored).
  const subjects = ['dark mode', 'short answers', 'tabs over spaces', 'morning sessions', 'metric units', 'quiet keyboard', 'bullet points', 'plain text'];
  const many = subjects.map((subject) => staged(`I prefer ${subject}`, { category: 'preference' }));
  assert.equal(MAX_CANDIDATES_PER_TURN, 5, 'the per-turn cap is 5 (remediation §2)');
  assert.equal(store.capture('g:alice', many).length, MAX_CANDIDATES_PER_TURN);
  assert.equal(store.listApproved('g:alice').length, MAX_CANDIDATES_PER_TURN);

  const other = createMemoryStore();
  const ambiguous = detectMemoryCandidates('Remember this.');
  assert.equal(ambiguous.candidates.length, 0);
  assert.equal(other.capture('g:alice', ambiguous.candidates).length, 0);
  assert.equal(other.capture('g:alice', null).length, 0);
  assert.equal(other.capture('', [staged('some text')]).length, 0);
  assert.equal(other.listApproved('g:alice').length, 0);
});

test('validation helpers match the store rules', () => {
  assert.equal(validateMemoryText('x'.repeat(401)).ok, false);
  assert.equal(validateMemoryText('   ').ok, false);
  assert.equal(validateMemoryText('ok text').ok, true);
  assert.equal(validateMemoryCategory('preference').ok, true);
  assert.equal(validateMemoryCategory('meme').ok, false);
  assert.deepEqual(MEMORY_CATEGORIES, ['preference', 'project', 'goal', 'decision', 'knowledge']);
});

// --- Management REST surface (GET / PATCH / DELETE /approved) -----------------

const startRouter = async ({ persistence, summary = null, resolveGenerationAllowed } = {}) => {
  const store = createMemoryStore({ persistence });
  const app = express();
  app.use(express.json({ limit: '32kb' }));
  // Test double for auth.ensureGuest: owner comes from a header so the tests
  // exercise owner scoping without touching sessions or cookies.
  app.use('/api/memory', createMemoryRouter({
    store,
    ensureOwner: (request) => String(request.headers['x-test-owner'] || 'g:anon'),
    ...(summary ? { summary } : {}),
    ...(resolveGenerationAllowed ? { resolveGenerationAllowed } : {})
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { store, base, close: () => new Promise((resolve) => server.close(resolve)) };
};

test('routes: GET /approved is owner-scoped and the suggestion routes are gone', async () => {
  const persistence = createFakePersistence();
  const { store, base, close } = await startRouter({ persistence });
  try {
    store.capture('g:alice', [staged('I prefer dark mode', { category: 'preference' })]);

    const alice = await (await fetch(`${base}/api/memory/approved`, { headers: { 'x-test-owner': 'g:alice' } })).json();
    assert.equal(alice.memories.length, 1);
    assert.equal(alice.memories[0].text, 'I prefer dark mode');
    const bob = await (await fetch(`${base}/api/memory/approved`, { headers: { 'x-test-owner': 'g:bob' } })).json();
    assert.equal(bob.memories.length, 0, 'Bob must not see Alice\'s facts');

    // §1: no suggestion endpoints exist any more — nothing to approve.
    for (const path of ['/api/memory/suggestions', '/api/memory/suggestions/anything/approve', '/api/memory/suggestions/anything/reject']) {
      const missing = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
        body: '{}'
      });
      assert.equal(missing.status, 404, `suggestion route must be gone: ${path}`);
    }
  } finally {
    await close();
  }
});

test('routes: edit and delete facts with server-enforced ownership', async () => {
  const persistence = createFakePersistence();
  const { store, base, close } = await startRouter({ persistence });
  try {
    const [fact] = store.capture('g:alice', [staged('draft memory text')]);
    const id = fact.id;

    // Alice edits it — the change lands in persistent storage.
    const patchRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'I prefer concise answers', category: 'preference' })
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.ok, true);
    assert.equal(patchBody.memory.text, 'I prefer concise answers');
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers');

    // Bob can neither edit nor delete it — a foreign id simply 404s, so the
    // server never trusts an id the frontend might supply.
    const bobPatch = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:bob' },
      body: JSON.stringify({ text: 'hijacked' })
    });
    assert.equal(bobPatch.status, 404);
    const bobDelete = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:bob' }
    });
    assert.equal(bobDelete.status, 404);
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers', 'Bob changed nothing');

    // Validation happens BEFORE storage: secrets and empty payloads are 400.
    const secretRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'password is hunter2' })
    });
    assert.equal(secretRes.status, 400);
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers', 'the refused edit changed nothing');

    const nothingRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });
    assert.equal(nothingRes.status, 400);

    // Alice deletes it — the row is GONE from storage.
    const deleteRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(deleteRes.status, 200);
    assert.equal((await deleteRes.json()).ok, true);
    assert.equal(persistence.rows.get('g:alice').has(id), false);

    // Unknown and malformed ids.
    const unknown = await fetch(`${base}/api/memory/approved/${randomUUID()}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(unknown.status, 404);
    const malformed = await fetch(`${base}/api/memory/approved/not-a-uuid`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(malformed.status, 400);
  } finally {
    await close();
  }
});

test('routes: DELETE /approved clears every fact for the owner only', async () => {
  const persistence = createFakePersistence();
  const { store, base, close } = await startRouter({ persistence });
  try {
    store.capture('g:alice', [staged('first fact'), staged('second fact')]);
    store.capture('g:bob', [staged('bob fact')]);

    const res = await fetch(`${base}/api/memory/approved`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.cleared, 2, 'the count reports what was removed');
    assert.equal(persistence.rows.get('g:alice')?.size || 0, 0, 'the rows are gone from storage');
    assert.equal(store.listApproved('g:alice').length, 0);
    assert.equal(store.listApproved('g:bob').length, 1, 'Bob keeps his facts');
    assert.equal(persistence.rows.get('g:bob').size, 1);

    // Clearing twice is idempotent, not an error.
    const again = await fetch(`${base}/api/memory/approved`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal((await again.json()).cleared, 0);
  } finally {
    await close();
  }
});


// --- Provider independence ------------------------------------------------------

test('memory module names no provider id (shared intelligence layer only)', () => {
  const source = readFileSync(fileURLToPath(new URL('./memory.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /ollama|gemini|groq/i,
    'memory detection and staging must stay provider-agnostic');
});

// =========================================================================
// Phase 4.3: persistent memory storage
// =========================================================================
// Helpers:
//   - sqlitePersistence: the SAME adapter shape server.mjs wires into the
//     store (data.mjs → chat_memories table in a real SQLite file);
//   - createFakePersistence: an in-memory double that RECORDS every write,
//     so tests can prove exactly what must never be stored;
//   - withUserDataDb: temp database per test, always cleaned up.

const sqlitePersistence = (userDataStore) => ({
  list: (ownerKey) => userDataStore.listChatMemories(ownerKey),
  insert: (ownerKey, memory) => userDataStore.insertChatMemory(ownerKey, memory),
  update: (ownerKey, id, patch) => userDataStore.updateChatMemory(ownerKey, id, patch),
  delete: (ownerKey, id) => {
    userDataStore.deleteChatMemory(ownerKey, id);
    return { ok: true }; // idempotent: already gone is still the desired state
  },
  replace: (ownerKey, oldId, memory) => userDataStore.replaceChatMemory(ownerKey, oldId, memory),
  deleteAll: (ownerKey) => {
    const cleared = userDataStore.deleteAllChatMemories(ownerKey);
    return { ok: true, cleared };
  },
  // Consent (remediation §4): same adapter shape server.mjs wires in.
  getSetting: (ownerKey, key) => userDataStore.getSetting(ownerKey, key),
  setSetting: (ownerKey, key, input) => userDataStore.setSetting(ownerKey, key, input)
});

const createFakePersistence = () => {
  const rows = new Map(); // ownerKey -> Map(id -> memory)
  const writes = [];
  // Mirrors server.mjs: removals invalidate the derived summary (§3), so a
  // deleted fact can never come back from stale derived data.
  const summaryHooks = { onFactsRemoved: () => {} };
  const bucketFor = (ownerKey) => {
    let entry = rows.get(ownerKey);
    if (!entry) {
      entry = new Map();
      rows.set(ownerKey, entry);
    }
    return entry;
  };
  return {
    rows,
    writes,
    summaryHooks,
    list: (ownerKey) => [...(rows.get(ownerKey)?.values() || [])].map((memory) => ({ ...memory })),
    insert: (ownerKey, memory) => {
      writes.push(['insert', ownerKey, memory.id]);
      bucketFor(ownerKey).set(memory.id, { ...memory });
      return { ok: true };
    },
    update: (ownerKey, id, patch) => {
      const existing = bucketFor(ownerKey).get(id);
      if (!existing) return { missing: true };
      writes.push(['update', ownerKey, id]);
      Object.assign(existing, patch);
      return { ok: true };
    },
    delete: (ownerKey, id) => {
      bucketFor(ownerKey).delete(id);
      writes.push(['delete', ownerKey, id]);
      summaryHooks.onFactsRemoved(ownerKey);
      return { ok: true };
    },
    replace: (ownerKey, oldId, memory) => {
      bucketFor(ownerKey).delete(oldId);
      bucketFor(ownerKey).set(memory.id, { ...memory });
      writes.push(['replace', ownerKey, oldId, memory.id]);
      return { ok: true };
    },
    deleteAll: (ownerKey) => {
      const bucket = rows.get(ownerKey);
      const cleared = bucket ? bucket.size : 0;
      rows.set(ownerKey, new Map());
      writes.push(['deleteAll', ownerKey, cleared]);
      summaryHooks.onFactsRemoved(ownerKey);
      return { ok: true, cleared };
    }
  };
};

const withUserDataDb = async (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-memory-'));
  const dbPath = path.join(dir, 'user-data.db');
  const openHandles = [];
  const open = () => {
    const db = createUserDataStore({ dbPath });
    openHandles.push(db);
    return db;
  };
  try {
    await fn({ open, dbPath });
  } finally {
    // Tests close their own handles (restart simulations close and reopen);
    // this cleanup is a safety net so the temp dir can always be removed.
    for (const db of openHandles) {
      try { db.close(); } catch { /* already closed */ }
    }
    rmSync(dir, { recursive: true, force: true });
  }
};

// --- 1. Restart persistence ----------------------------------------------------

test('1. captured memories persist after a server restart (real SQLite)', async () => {
  await withUserDataDb(async ({ open }) => {
    let db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    const items = store.capture('g:alice', detectMemoryCandidates('Remember that I prefer beginner-friendly explanations').candidates);
    assert.equal(items.length, 1, 'capture stores silently in one turn (no approval step)');
    assert.ok(items[0].approvedAt);

    db.close(); // the restart: every in-process map dies with the process
    db = open(); // same database file, fresh process
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db) });
    const reloaded = restarted.listApproved('g:alice');
    assert.equal(reloaded.length, 1, 'the captured memory must survive the restart');
    assert.equal(reloaded[0].text, 'I prefer beginner-friendly explanations');
    assert.equal(reloaded[0].category, 'preference');
    assert.equal(reloaded[0].explicit, true);
    assert.ok(reloaded[0].approvedAt);
    db.close();
  });
});

// --- 2. Cross-conversation recall ---------------------------------------------

test('2. a new conversation retrieves relevant captured memories after a restart', async () => {
  await withUserDataDb(async ({ open }) => {
    let db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    // Conversation A: two unrelated facts captured silently.
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer beginner-friendly explanations').candidates);
    store.capture('g:alice', detectMemoryCandidates('Remember that my project is a solar tracker').candidates);
    db.close();

    // Conversation B in a FRESH process: only the relevant memory comes back.
    db = open();
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db) });
    const approved = restarted.listApproved('g:alice');
    assert.equal(approved.length, 2);

    const recalled = selectRelevantMemories(approved, 'Explain this physics concept');
    assert.equal(recalled.length, 1, 'exactly the relevant memory, not everything');
    assert.equal(recalled[0].text, 'I prefer beginner-friendly explanations');
    const context = buildMemoryContext(recalled);
    assert.ok(context.startsWith('Saved memories'));
    assert.ok(context.includes('beginner-friendly'));

    // An unrelated prompt injects NOTHING (no full-memory stuffing).
    assert.equal(selectRelevantMemories(approved, 'What is the capital of France').length, 0);

    // Size limits are enforced (count and characters).
    assert.equal(
      selectRelevantMemories(approved, 'Explain project physics prefer solar concept tracker beginner', { maxItems: 1 }).length,
      1,
      'maxItems caps the injection'
    );
    const tiny = selectRelevantMemories(approved, 'explain project prefer solar', { maxChars: 20 });
    assert.equal(tiny.length, 1);
    assert.ok(tiny[0].text.length <= 20, 'maxChars caps a single oversized memory');
    db.close();
  });
});

// --- 3. Silent capture: no pending layer ---------------------------------------

test('3. facts are captured silently and persisted immediately — no pending layer', async () => {
  const persistence = createFakePersistence();
  const store = createMemoryStore({ persistence });
  const detection = detectMemoryCandidates('I prefer dark mode over light mode'); // implicit
  const items = store.capture('g:alice', detection.candidates);
  assert.equal(items.length, 1, 'implicit durable facts are captured without any user prompt');
  assert.ok(items[0].approvedAt, 'a captured fact is a stored fact (no approval step exists)');
  assert.equal(persistence.writes.length, 1, 'capture writes straight through — nothing waits for approval');
  assert.equal(persistence.list('g:alice').length, 1);

  // A restart hydrates the same fact from storage: there is no in-process
  // pending layer that could die with the process.
  const restarted = createMemoryStore({ persistence });
  assert.equal(restarted.listApproved('g:alice').length, 1);

  // Non-durable utterances are never captured at all (§2): questions,
  // hypotheticals and quoted text produce no candidates.
  const questions = detectMemoryCandidates('What is the capital of France? If I were rich, would I travel more?');
  assert.equal(questions.candidates.length, 0, 'questions and hypotheticals are not facts');
  assert.equal(store.capture('g:alice', questions.candidates).length, 0);
  const quoted = detectMemoryCandidates('The article said "users prefer dark mode" but I disagree');
  assert.equal(quoted.candidates.length, 0, 'quoted text is not the user\'s own fact');
});

// --- 4. Deleted facts are never retrieved ---------------------------------------

test('4. deleted facts are not stored and never retrieved', async () => {
  const persistence = createFakePersistence();
  const store = createMemoryStore({ persistence });
  store.capture('g:alice', [staged('I prefer short answers', { category: 'preference' })]);
  const [fact] = store.listApproved('g:alice');
  assert.equal(store.deleteApproved('g:alice', fact.id), true);
  assert.ok(persistence.writes.some(([op]) => op === 'delete'), 'the row is removed from storage');
  assert.equal(persistence.list('g:alice').length, 0);

  const restarted = createMemoryStore({ persistence });
  const approved = restarted.listApproved('g:alice');
  assert.equal(approved.length, 0, 'a restart cannot resurrect a deleted fact');
  assert.equal(selectRelevantMemories(approved, 'short answers please').length, 0);
});

// --- 5. Editing persists -------------------------------------------------------

test('5. editing a memory updates persistent storage', async () => {
  await withUserDataDb(async ({ open }) => {
    let db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    store.capture('g:alice', [staged('draft memory text')]);
    const id = store.listApproved('g:alice')[0].id;

    const updated = store.updateApproved('g:alice', id, { text: 'I prefer concise answers', category: 'preference' });
    assert.equal(updated.ok, true);
    assert.equal(updated.memory.text, 'I prefer concise answers');

    // A restart shows the EDITED value, same row, no duplication.
    db.close();
    db = open();
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db) });
    const reloaded = restarted.listApproved('g:alice');
    assert.equal(reloaded.length, 1, 'editing must not duplicate the row');
    assert.equal(reloaded[0].id, id, 'the id is stable across an edit');
    assert.equal(reloaded[0].text, 'I prefer concise answers');
    assert.equal(reloaded[0].category, 'preference');

    // Secrets are refused on edit BEFORE storage; the row stays unchanged.
    const refused = restarted.updateApproved('g:alice', id, { text: 'password is hunter2' });
    assert.ok(refused.error, 'the secret edit must be refused');
    assert.equal(restarted.listApproved('g:alice')[0].text, 'I prefer concise answers');
    db.close();
  });
});

// --- 6. Deleting persists and blocks retrieval ---------------------------------

test('6. deleting a memory removes it from storage and future retrieval', async () => {
  await withUserDataDb(async ({ open }) => {
    let db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer beginner-friendly explanations').candidates);
    const id = store.listApproved('g:alice')[0].id;

    assert.equal(store.deleteApproved('g:alice', id), true);
    assert.equal(store.listApproved('g:alice').length, 0);
    assert.equal(db.listChatMemories('g:alice').length, 0, 'the ROW is gone from the database');

    db.close(); // restart cannot bring it back
    db = open();
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db) });
    const approved = restarted.listApproved('g:alice');
    assert.equal(approved.length, 0);
    assert.equal(selectRelevantMemories(approved, 'Explain this physics concept').length, 0);
    assert.equal(buildMemoryContext([]), '');
    assert.equal(restarted.deleteApproved('g:alice', randomUUID()), false, 'unknown ids are no-ops');
    db.close();
  });
});

// --- 7. Duplicates --------------------------------------------------------------

test('7. duplicate memories are stored exactly once', async () => {
  await withUserDataDb(async ({ open }) => {
    const db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer tabs over spaces').candidates);
    store.capture('g:alice', detectMemoryCandidates('  remember that i prefer tabs over spaces  ').candidates);
    store.capture('g:alice', [{ text: 'I PREFER TABS OVER SPACES', category: 'preference', explicit: true, reason: 'dup' }]);
    assert.equal(db.listChatMemories('g:alice').length, 1, 'identical captured text is stored once');

    // An identical statement after capture is never stored again.
    assert.equal(
      store.capture('g:alice', [staged('I prefer tabs over spaces', { category: 'preference' })]).length,
      0,
      'stored text is never captured twice'
    );
    assert.equal(store.listApproved('g:alice').length, 1);
    db.close();
  });
});

// --- 8. Corrections: latest statement wins, atomically --------------------------

test('8. a correction replaces the old fact silently — one row, no stale copy', async () => {
  await withUserDataDb(async ({ open }) => {
    const db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });

    // Conversation A: the original preference is captured and persisted.
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer short answers').candidates);
    const original = store.listApproved('g:alice')[0];

    // Later the user states the OPPOSITE. There is no card and no prompt:
    // the newest statement WINS via ONE atomic replace (delete + insert
    // committed together), so a stale copy can never linger.
    const detection = detectMemoryCandidates('Remember that I now prefer detailed explanations');
    assert.equal(detection.candidates.length, 1);
    assert.equal(detection.candidates[0].category, 'preference', 'a changed preference still classifies as a preference');
    const items = store.capture('g:alice', detection.candidates);
    assert.equal(items.length, 1, 'the correction is captured silently in the same turn');

    const rows = db.listChatMemories('g:alice');
    assert.equal(rows.length, 1, 'exactly one memory remains after a correction — no stale sibling');
    assert.equal(rows[0].id, original.id, 'the correction replaces the fact in place: same identity, newest text');
    assert.equal(rows[0].text, 'I now prefer detailed explanations', 'the NEWEST statement is what persists');

    // A restart hydrates the replacement only: the deleted fact must not
    // come back from storage or from any derived data.
    db.close();
    const db2 = open(); // same database file, fresh handle = fresh process
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db2) });
    const reloaded = restarted.listApproved('g:alice');
    assert.equal(reloaded.length, 1, 'no resurrection after a restart');
    assert.equal(reloaded[0].text, 'I now prefer detailed explanations');

    // Detection still surfaces conflicts for the model-facing instruction
    // path and for tests, without any UI card.
    const conflicts = restarted.findConflicts('g:alice', [
      { text: 'I now prefer brief bullet points', category: 'preference' }
    ]);
    assert.equal(conflicts.length, 1, 'findConflicts still reports the conflicting stored fact');
    assert.equal(conflicts[0].text, 'I now prefer detailed explanations');

    // A DISTINCT memory in the same category coexists untouched (no false
    // conflict from mere shared words like "prefer").
    restarted.capture('g:alice', detectMemoryCandidates('Remember that I prefer dark mode').candidates);
    assert.equal(restarted.listApproved('g:alice').length, 2, 'unrelated preferences coexist');

    // The model instruction for an explicit remember-request never claims a
    // conflict is pending — there is no approval flow anymore.
    const instructions = buildMemoryInstructions({ explicit: detection.candidates[0], blockedSensitive: false });
    assert.ok(instructions.includes('saved it as a memory'));
    assert.ok(!instructions.includes('NOT saved it yet'));

    // Direct unit coverage of both conflict rules.
    const saved = [
      { id: 'm1', text: 'I prefer short answers', category: 'preference' },
      { id: 'm2', text: 'The deploy command is npm run build', category: 'knowledge' }
    ];
    assert.equal(findConflictingMemory(saved, { text: 'I now prefer detailed explanations', category: 'preference' })?.id, 'm1',
      'the spec example: change wording + shared content conflicts');
    assert.equal(findConflictingMemory(saved, { text: 'I prefer short concise answers', category: 'preference' })?.id, 'm1',
      'a restatement of the same subject conflicts');
    assert.equal(findConflictingMemory(saved, { text: 'I prefer dark mode', category: 'preference' }), null,
      'a new distinct fact does not conflict');
    assert.equal(findConflictingMemory(saved, { text: 'I now use vim keybindings', category: 'preference' }), null,
      'change wording with NO shared content does not conflict');
    assert.equal(findConflictingMemory(saved, { text: 'I prefer short answers', category: 'preference' }), null,
      'identical text is dedupe, never a conflict');
    db2.close();
  });
});

// --- 9. Owner isolation ---------------------------------------------------------

test('9. user A cannot see, edit or delete user B\'s memories', async () => {
  await withUserDataDb(async ({ open }) => {
    const db = open();
    const persistence = sqlitePersistence(db);

    // Alice captures a memory in the shared database.
    const alice = createMemoryStore({ persistence });
    alice.capture('g:alice', detectMemoryCandidates('Remember that I prefer beginner-friendly explanations').candidates);
    const aliceId = alice.listApproved('g:alice')[0].id;

    // Bob, using the SAME database, gets a store of his own.
    const bob = createMemoryStore({ persistence });
    assert.equal(bob.listApproved('g:bob').length, 0, 'Bob must not see Alice\'s memories');
    assert.equal(bob.updateApproved('g:bob', aliceId, { text: 'hijacked' }).missing, true, 'a foreign id does not exist for Bob');
    assert.equal(bob.deleteApproved('g:bob', aliceId), false, 'Bob cannot delete Alice\'s memory');
    assert.equal(bob.findConflicts('g:bob', [{ text: 'I now prefer detailed explanations', category: 'preference' }]).length, 0,
      'conflict detection is owner-scoped too');

    // Alice is untouched; the table still holds exactly her one row.
    const aliceRows = db.listChatMemories('g:alice');
    assert.equal(aliceRows.length, 1);
    assert.equal(aliceRows[0].text, 'I prefer beginner-friendly explanations');
    assert.equal(db.listChatMemories('g:bob').length, 0);
    db.close();
  });
});

// --- 10. Sensitive information --------------------------------------------------

test('10. secrets are blocked from storage AND retrieval (never model-dependent)', async () => {
  await withUserDataDb(async ({ open }) => {
    const db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });

    // (a) An explicit secret command stores nothing at all.
    const detection = detectMemoryCandidates('Remember my password is hunter2hunter2');
    assert.ok(detection.blockedSensitive);
    assert.equal(store.capture('g:alice', detection.candidates).length, 0);
    assert.equal(db.listChatMemories('g:alice').length, 0);

    // (b) Editing an existing memory INTO a secret is refused server-side.
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer short answers').candidates);
    const id = store.listApproved('g:alice')[0].id;
    const refused = store.updateApproved('g:alice', id, { text: 'api_key: sk-proj-abc123def456ghi789' });
    assert.ok(refused.error, 'the secret edit must be refused');
    assert.equal(db.listChatMemories('g:alice')[0].text, 'I prefer short answers', 'storage unchanged');

    // (c) Even a POISONED row (inserted past the store's guard) is filtered
    //     at retrieval — a secret never reaches a provider's context.
    db.insertChatMemory('g:alice', {
      id: randomUUID(),
      text: 'my token is gsk_abcdefghijklmnopqrstuvwx',
      category: 'knowledge',
      explicit: false,
      approvedAt: Date.now(),
      createdAt: Date.now(),
      updatedAt: Date.now()
    });
    const poisoned = db.listChatMemories('g:alice');
    assert.equal(poisoned.length, 2, 'the poisoned row exists in the table');
    const retrieved = selectRelevantMemories(poisoned, 'what is my token gsk_abcdefghijklmnopqrstuvwx');
    assert.equal(retrieved.length, 0, 'a secret must never be retrieved');
    assert.ok(!buildMemoryContext(retrieved).includes('gsk_'));
    db.close();
  });
});

// --- 11. Provider independence --------------------------------------------------

test('11. Ollama, Gemini and Groq share ONE memory layer (source-verified)', () => {
  const serverSource = readFileSync(fileURLToPath(new URL('../server.mjs', import.meta.url)), 'utf8');
  const providerSource = readFileSync(fileURLToPath(new URL('../assets/js/ai/modelProvider.js', import.meta.url)), 'utf8');

  // Exactly ONE suggestion store and ONE retrieval path exist server-side —
  // every provider reads the same source; there is no per-provider store.
  assert.equal((serverSource.match(/createMemoryStore\(/g) || []).length, 1);
  assert.equal((serverSource.match(/selectRelevantMemories\(/g) || []).length, 1);

  // The retrieved memory context is injected into the SHARED system prompt,
  // assembled before the evidence message and any provider-specific fitting.
  assert.match(serverSource, /const systemPrompt = \[[^\n]*memoryContext[^\n]*\]/);
  assert.ok(
    serverSource.indexOf('const systemPrompt') < serverSource.indexOf('const evidenceMessage'),
    'memory context must be assembled before provider-specific context fitting'
  );
  assert.equal((serverSource.match(/shouldIncludeMemories\(/g) || []).length, 1, 'the consent gate is applied once, in the shared route');

  // The browser never builds memory context itself — it forwards only the
  // consent BOOLEAN; retrieval belongs to the server for ALL providers.
  assert.match(providerSource, /shareMemoriesWithCloud/);
  assert.doesNotMatch(providerSource, /\/api\/memory/);

  // Consent truth table: local always gets memories; cloud NEVER gets them
  // without consent, and unknown/legacy hosts count as non-local so a
  // missing `location` can never leak memories either. The gate itself has
  // NO default — the default ON for undecided owners lives in
  // resolveCloudConsent() (covered by the remediation tests below), which
  // server.mjs applies BEFORE this gate on every request.
  assert.equal(shouldIncludeMemories({ location: 'local' }), true);
  assert.equal(shouldIncludeMemories({ location: 'local', shareMemoriesWithCloud: false }), true, 'local needs no consent');
  assert.equal(shouldIncludeMemories({ location: 'cloud' }), false, 'cloud must NEVER get memories silently');
  assert.equal(shouldIncludeMemories({ location: 'cloud', shareMemoriesWithCloud: true }), true, 'explicit consent opts in');
  assert.equal(shouldIncludeMemories({ location: null, shareMemoriesWithCloud: true }), true);
  assert.equal(shouldIncludeMemories({ location: null }), false);
  assert.equal(shouldIncludeMemories({}), false);
});

// --- 12. Existing functionality stays intact ------------------------------------

test('12. existing conversations and the legacy memory table stay intact', async () => {
  await withUserDataDb(async ({ open, dbPath }) => {
    const db = open();
    // A conversation in the same store the chat UI uses.
    const saved = db.saveConversation('g:alice', {
      id: randomUUID(),
      title: 'Existing chat',
      model: 'qwen2.5:3b',
      messages: [{ role: 'user', content: 'hello' }, { role: 'assistant', content: 'hi there' }]
    });
    assert.equal(saved.ok, true);
    const conversationId = saved.conversation.id;

    // Memory writes (capture → edit → delete) must not disturb it.
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });
    store.capture('g:alice', detectMemoryCandidates('Remember that I prefer short answers').candidates);
    const memoryId = store.listApproved('g:alice')[0].id;
    store.updateApproved('g:alice', memoryId, { text: 'I prefer very short answers' });
    store.deleteApproved('g:alice', memoryId);

    const conversations = db.listConversations('g:alice');
    assert.equal(conversations.length, 1);
    assert.equal(conversations[0].id, conversationId);
    assert.equal(conversations[0].messages.length, 2);
    assert.equal(conversations[0].messages[0].content, 'hello');

    // The legacy saved_memory key/value API is untouched (still empty), and
    // the deleted chat memory stays deleted.
    assert.deepEqual(db.listMemory('g:alice'), []);
    assert.deepEqual(db.listChatMemories('g:alice'), []);

    // The migration is purely additive: after a reopen both tables coexist.
    db.close();
    const reopened = createUserDataStore({ dbPath });
    assert.equal(reopened.listConversations('g:alice').length, 1, 'conversations survive the migration untouched');
    assert.deepEqual(reopened.listMemory('g:alice'), [], 'legacy table untouched');
    reopened.close();
  });
});

// --- Management REST surface (PATCH / DELETE /approved/:id) ---------------------

test('routes: edit and delete SAVED memories with server-enforced ownership', async () => {
  const persistence = createFakePersistence();
  const { store, base, close } = await startRouter({ persistence });
  try {
    store.capture('g:alice', [staged('draft memory text')]);
    const id = store.listApproved('g:alice')[0].id;

    // Alice edits it — the change lands in persistent storage.
    const patchRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'I prefer concise answers', category: 'preference' })
    });
    assert.equal(patchRes.status, 200);
    const patchBody = await patchRes.json();
    assert.equal(patchBody.ok, true);
    assert.equal(patchBody.memory.text, 'I prefer concise answers');
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers');

    // Bob can neither edit nor delete it — a foreign id simply 404s, so the
    // server never trusts an id the frontend might supply.
    const bobPatch = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:bob' },
      body: JSON.stringify({ text: 'hijacked' })
    });
    assert.equal(bobPatch.status, 404);
    const bobDelete = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:bob' }
    });
    assert.equal(bobDelete.status, 404);
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers', 'Bob changed nothing');

    // Validation happens BEFORE storage: secrets and empty payloads are 400.
    const secretRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'password is hunter2' })
    });
    assert.equal(secretRes.status, 400);
    assert.equal(persistence.rows.get('g:alice').get(id).text, 'I prefer concise answers', 'the refused edit changed nothing');

    const nothingRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });
    assert.equal(nothingRes.status, 400);

    // Alice deletes it — the row is GONE from storage.
    const deleteRes = await fetch(`${base}/api/memory/approved/${id}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(deleteRes.status, 200);
    assert.equal((await deleteRes.json()).ok, true);
    assert.equal(persistence.rows.get('g:alice').has(id), false);

    // Unknown and malformed ids.
    const unknown = await fetch(`${base}/api/memory/approved/${randomUUID()}`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(unknown.status, 404);
    const malformed = await fetch(`${base}/api/memory/approved/not-a-uuid`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(malformed.status, 400);
  } finally {
    await close();
  }
});

// =========================================================================
// Phase 4.3 REMEDIATION (§2–§4): recall, capture and consent regressions
// =========================================================================

const approvedMemory = (text, category = 'knowledge', approvedAt = Date.now()) => ({
  id: randomUUID(), text, category, approvedAt
});

// --- §2: the name-retrieval failure and its siblings --------------------------

test('R1. "I am HUNAIN" is recalled for "whats my name" in a NEW conversation', () => {
  const memories = [
    approvedMemory('I am HUNAIN', 'knowledge', 2),
    approvedMemory('I prefer dark mode', 'preference', 1)
  ];
  const recalled = selectRelevantMemories(memories, 'whats my name');
  assert.equal(recalled.length, 1, 'exactly the name memory — not everything');
  assert.equal(recalled[0].text, 'I am HUNAIN');
  const context = buildMemoryContext(recalled);
  assert.ok(context.startsWith('Saved memories'), 'the context block must be injected');
  assert.ok(context.includes('I am HUNAIN'));
  // The model is told to separate saved facts from guesses: it may only use
  // what is listed, and must admit when a value is not saved.
  assert.match(context, /never invent/i);
  assert.match(context, /never fabricate/i);
  assert.match(context, /not written here/i);
});

test('R2. "My name is Hunain Khan" is recalled for "Who am I?" (a tokenless query)', () => {
  const memories = [
    approvedMemory('My name is Hunain Khan', 'knowledge', 2),
    approvedMemory('My project is a solar tracker', 'project', 1)
  ];
  const recalled = selectRelevantMemories(memories, 'Who am I?');
  assert.equal(recalled.length, 1, '"Who am I?" has no content tokens — the concept must still match');
  assert.equal(recalled[0].text, 'My name is Hunain Khan');
  assert.ok(buildMemoryContext(recalled).includes('Hunain Khan'));

  // Other natural phrasings of the same identity question.
  for (const query of ['Do you know who I am?', 'what do you know about me?', 'tell me about myself']) {
    const variant = selectRelevantMemories(memories, query);
    assert.equal(variant.length, 1, `identity phrasing must retrieve: ${query}`);
    assert.equal(variant[0].text, 'My name is Hunain Khan');
  }
});

test('R3. "I prefer dark mode" is recalled for "What interface theme do I prefer?"', () => {
  const recalled = selectRelevantMemories(
    [approvedMemory('I prefer dark mode', 'preference', 1)],
    'What interface theme do I prefer?'
  );
  assert.equal(recalled.length, 1);
  assert.ok(buildMemoryContext(recalled).includes('I prefer dark mode'));
});

test('R4. "I prefer beginner-friendly explanations" is recalled for "How should you explain things?"', () => {
  const recalled = selectRelevantMemories(
    [approvedMemory('I prefer beginner-friendly explanations', 'preference', 1)],
    'How should you explain things?'
  );
  assert.equal(recalled.length, 1);
  assert.ok(buildMemoryContext(recalled).includes('beginner-friendly'));
});

test('R5. relevant memories are retrieved even when exact words differ', () => {
  // No shared content words: "concise answers" vs "keep your replies short".
  const wording = selectRelevantMemories(
    [approvedMemory('I prefer concise answers', 'preference', 1)],
    'Can you keep your replies short?'
  );
  assert.equal(wording.length, 1, 'the concept must bridge different wording');
  assert.ok(buildMemoryContext(wording).includes('concise answers'));

  // "Where am I studying?" vs "I study computer science at NUST".
  const learning = selectRelevantMemories(
    [approvedMemory('I study computer science at NUST', 'knowledge', 1)],
    'Where am I studying?'
  );
  assert.equal(learning.length, 1);
  assert.ok(buildMemoryContext(learning).includes('NUST'));
});

test('R6. unrelated memories are never injected; an unrelated prompt injects nothing', () => {
  const memories = [
    approvedMemory('I am HUNAIN', 'knowledge', 3),
    approvedMemory('I prefer dark mode', 'preference', 2),
    approvedMemory('My project is a solar tracker', 'project', 1)
  ];
  assert.deepEqual(
    selectRelevantMemories(memories, 'whats my name').map((memory) => memory.text),
    ['I am HUNAIN'],
    'a name question pulls ONLY the identity memory'
  );
  assert.deepEqual(
    selectRelevantMemories(memories, 'What interface theme do I prefer?').map((memory) => memory.text),
    ['I prefer dark mode'],
    'a theme question pulls ONLY the theme memory'
  );
  assert.equal(
    selectRelevantMemories(memories, 'Can you write a poem about the ocean?').length, 0,
    'an unrelated prompt injects nothing'
  );
  // With no memories there is no context block at all — nothing to quote.
  assert.equal(buildMemoryContext([]), '');
  // Memories EXIST but none match: the block says so, so the model admits
  // nothing is saved instead of inventing a value (e.g. a name).
  const noneRelevant = buildMemoryContext([], { totalKnown: 3 });
  assert.match(noneRelevant, /NONE of them are relevant/);
  assert.match(noneRelevant, /not saved/);
});

// --- §3: capture from ORDINARY conversation ----------------------------------

test('R7. ordinary statements become candidates without any "Remember" command', () => {
  const cases = [
    ['My name is Hunain Khan', 'knowledge'],
    ['I am HUNAIN', 'knowledge'],
    ['I study computer science at NUST', 'knowledge'],
    ['I work as a data engineer', 'knowledge'],
    ['I live in Karachi', 'knowledge'],
    ['My dream is to build my own startup', 'goal'],
    ['I am thinking of building a journaling app', 'project'],
    ['I decided to use PostgreSQL for storage', 'decision'],
    ['Keep your replies short', 'preference'],
    ['Actually, my name is Hunain', 'knowledge'] // a correction still captures
  ];
  for (const [prompt, category] of cases) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.candidates.length, 1, `expected exactly one candidate for: ${prompt}`);
    assert.equal(detection.candidates[0].category, category, `wrong category for: ${prompt}`);
    assert.equal(detection.candidates[0].explicit, false, 'ordinary conversation stays implicit');
  }
});

test('R8. questions, hypotheticals and temporary statements are never captured', () => {
  const noise = [
    'Do I prefer dark mode',                     // inversion question without "?"
    'What if I preferred dark mode',             // hypothetical
    'I would prefer dark mode if I were you',    // hypothetical
    'For example, I would prefer dark mode',     // example, not a personal fact
    'Imagine my name is Hunain',                 // not a real statement
    'I prefer dark mode today',                  // temporary
    'Right now I study computer science',        // temporary
    'I am working on it right now'               // temporary activity
  ];
  for (const prompt of noise) {
    const detection = detectMemoryCandidates(prompt);
    assert.equal(detection.candidates.length, 0, `unexpected candidate for: ${prompt}`);
    assert.equal(detection.explicit.explicit, false, `unexpected explicit flag for: ${prompt}`);
  }
});

test('R9. one turn never duplicates a fact and stays capped at MAX_CANDIDATES_PER_TURN', () => {
  const duplicate = detectMemoryCandidates('My name is Hunain Khan. I prefer dark mode. I prefer dark mode.');
  assert.equal(duplicate.candidates.length, 2, 'the repeated sentence is de-duplicated');
  assert.equal(new Set(duplicate.candidates.map((c) => c.text.toLowerCase())).size, 2);

  // A busy turn with more durable facts than the cap keeps the first N —
  // never one candidate per sentence, never unbounded (§2).
  const many = detectMemoryCandidates(
    'My name is Hunain Khan. I prefer dark mode. I study computer science. My project is a solar tracker. ' +
    'My goal is to ship version one. I prefer short answers. I prefer tabs over spaces. I prefer morning study sessions.'
  );
  assert.equal(many.candidates.length, MAX_CANDIDATES_PER_TURN,
    'hard cap of MAX_CANDIDATES_PER_TURN candidates per turn');
});

// --- §4: cloud-sharing consent — default ON, explicit choices, persistence ----

test('R10. two different names conflict; non-identity statements do not', () => {
  const hunain = approvedMemory('my name is Hunain Khan', 'knowledge');
  const zara = { text: 'my name is Zara Ahmed', category: 'knowledge' };

  // Identity vs identity: the two names share almost no tokens, so the
  // overlap rules alone would let both silently coexist. The identity rule
  // surfaces it as a conflict requiring explicit confirmation.
  assert.equal(findConflictingMemory([hunain], zara)?.id, hunain.id,
    'a different name must conflict with the saved name');

  // Same name re-stated → dedupe path, not a conflict.
  assert.equal(
    findConflictingMemory([hunain], { text: 'my name is Hunain Khan', category: 'knowledge' }),
    null,
    'an identical identity statement is a duplicate, not a conflict'
  );

  // Non-identity statements never trigger the identity rule: a job title
  // alongside a name is new information, not a contradiction.
  assert.equal(
    findConflictingMemory([hunain], { text: 'I work as a data analyst', category: 'knowledge' }),
    null,
    'a job statement must not conflict with the saved name'
  );
  assert.equal(
    findConflictingMemory([hunain], { text: 'I study computer science at NUST', category: 'knowledge' }),
    null,
    'a study statement must not conflict with the saved name'
  );
});

test('C1. cloud sharing defaults to ON and honours every explicit choice', () => {
  assert.equal(resolveCloudConsent(null), true, 'no stored preference → default ON');
  assert.equal(resolveCloudConsent(undefined), true, 'no stored preference → default ON');
  assert.equal(resolveCloudConsent({ key: CLOUD_CONSENT_SETTING, value: false, explicit: false }), true,
    'a non-explicit row is not a user choice → default ON');
  assert.equal(resolveCloudConsent({ key: CLOUD_CONSENT_SETTING, value: false, explicit: true }), false,
    'an explicit OFF is honoured');
  assert.equal(resolveCloudConsent({ key: CLOUD_CONSENT_SETTING, value: true, explicit: true }), true,
    'an explicit ON is honoured');
  assert.equal(resolveCloudConsent({ unavailable: true }), false,
    'an unreadable preference fails CLOSED (never a silent cloud send)');
});

test('C2. an explicit OFF preference survives a server restart (real SQLite)', async () => {
  await withUserDataDb(async ({ open }) => {
    let db = open();
    const store = createMemoryStore({ persistence: sqlitePersistence(db) });

    // Nothing stored yet → default ON, no row written behind the user's back.
    assert.equal(store.getConsent('g:alice'), null);
    assert.equal(resolveCloudConsent(store.getConsent('g:alice')), true);

    // The user turns sharing OFF — an explicit, persisted choice.
    assert.deepEqual(store.setConsent('g:alice', false), { ok: true, value: false });
    const row = db.getSetting('g:alice', CLOUD_CONSENT_SETTING);
    assert.equal(row.value, false);
    assert.equal(row.explicit, true, 'the choice is recorded as EXPLICIT');

    // Restart: a brand-new store over the same database.
    db.close();
    db = open();
    const restarted = createMemoryStore({ persistence: sqlitePersistence(db) });
    assert.equal(resolveCloudConsent(restarted.getConsent('g:alice')), false,
      'explicit OFF must survive the restart');
    // Owner isolation: Bob has no preference, so he still gets the default.
    assert.equal(restarted.getConsent('g:bob'), null);
    assert.equal(resolveCloudConsent(restarted.getConsent('g:bob')), true);

    // An explicit ON persists the same way.
    assert.equal(restarted.setConsent('g:bob', true).ok, true);
    db.close();
    db = open();
    const again = createMemoryStore({ persistence: sqlitePersistence(db) });
    assert.equal(resolveCloudConsent(again.getConsent('g:bob')), true);
    assert.equal(resolveCloudConsent(again.getConsent('g:alice')), false, 'Alice is untouched by Bob\'s choice');
    db.close();
  });
});

test('C3. consent routes: server-resolved default, persisted choice, owner scoping', async () => {
  await withUserDataDb(async ({ open }) => {
    const db = open();
    const { base, close } = await startRouter({ persistence: sqlitePersistence(db) });
    try {
      const get = (owner) => fetch(`${base}/api/memory/consent`, { headers: { 'x-test-owner': owner } });
      const put = (owner, body) => fetch(`${base}/api/memory/consent`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'x-test-owner': owner },
        body: JSON.stringify(body)
      });

      // Default ON for an owner who never chose, flagged as not-explicit.
      const initial = await (await get('g:alice')).json();
      assert.equal(initial.shareMemoriesWithCloud, true);
      assert.equal(initial.explicit, false);

      // Invalid payloads are refused — only a real boolean may be stored.
      assert.equal((await put('g:alice', { shareMemoriesWithCloud: 'yes' })).status, 400);
      assert.equal((await put('g:alice', {})).status, 400);

      // Explicit OFF → stored, resolved back as OFF for THIS owner only.
      const saved = await (await put('g:alice', { shareMemoriesWithCloud: false })).json();
      assert.equal(saved.ok, true);
      assert.equal(saved.shareMemoriesWithCloud, false);
      assert.equal(saved.explicit, true);
      const after = await (await get('g:alice')).json();
      assert.equal(after.shareMemoriesWithCloud, false, 'the server now enforces OFF');
      assert.equal(after.explicit, true);

      // Owner isolation: Bob still resolves to the default ON.
      const bob = await (await get('g:bob')).json();
      assert.equal(bob.shareMemoriesWithCloud, true);
      assert.equal(db.getSetting('g:bob', CLOUD_CONSENT_SETTING), null, 'Bob has no stored row');
      assert.equal(db.getSetting('g:alice', CLOUD_CONSENT_SETTING).value, false);

      // Back ON again — the user can change it at any time.
      const backOn = await (await put('g:alice', { shareMemoriesWithCloud: true })).json();
      assert.equal(backOn.shareMemoriesWithCloud, true);
      assert.equal(db.getSetting('g:alice', CLOUD_CONSENT_SETTING).value, true, 'one row, updated in place');
    } finally {
      await close();
    }
    db.close();
  });
});

test('C4. the server resolves consent from STORAGE, never from the request body', () => {
  const serverSource = readFileSync(fileURLToPath(new URL('../server.mjs', import.meta.url)), 'utf8');

  // Consent comes from the persisted per-owner preference…
  assert.match(serverSource, /resolveCloudConsent\(memoryStore\.getConsent\(ownerKey\)\)/);
  // …and the browser flag is never read as authorization.
  assert.ok(
    !/request\.body\?\.shareMemoriesWithCloud/.test(serverSource),
    'the client-supplied flag must not be consulted by the server'
  );
  // The gate is still applied exactly once, in the shared route.
  assert.equal((serverSource.match(/shouldIncludeMemories\(/g) || []).length, 1);

  // Truth table end-to-end: local ALWAYS gets memories (even when OFF)…
  assert.equal(shouldIncludeMemories({ location: 'local', shareMemoriesWithCloud: resolveCloudConsent(null) }), true);
  assert.equal(
    shouldIncludeMemories({ location: 'local', shareMemoriesWithCloud: resolveCloudConsent({ value: false, explicit: true }) }),
    true,
    'local Ollama still receives memories when cloud sharing is OFF'
  );
  // …cloud gets them by default…
  assert.equal(
    shouldIncludeMemories({ location: 'cloud', shareMemoriesWithCloud: resolveCloudConsent(null) }),
    true,
    'default ON for cloud providers too'
  );
  // …but NEVER when the user explicitly said OFF.
  assert.equal(
    shouldIncludeMemories({ location: 'cloud', shareMemoriesWithCloud: resolveCloudConsent({ value: false, explicit: true }) }),
    false,
    'explicit OFF blocks every cloud transmission'
  );
  assert.equal(
    shouldIncludeMemories({ location: null, shareMemoriesWithCloud: resolveCloudConsent({ unavailable: true }) }),
    false,
    'an unreadable preference blocks unknown hosts as well'
  );
});


// --- Phase 4.4 §6: semantic retrieval with DIFFERENT wording ----------------
// The two roadmap examples: no exact keyword overlap between the saved fact
// and the question, yet the right memory must come back — and nothing else.

test('S1. "I prefer beginner-friendly explanations" is recalled for "teach me ... from scratch" (§6)', () => {
  const memories = [
    approvedMemory('I prefer beginner-friendly explanations', 'preference', 2),
    approvedMemory('My project is a solar tracker', 'project', 1)
  ];
  const recalled = selectRelevantMemories(memories, 'Can you teach me this physics topic from scratch?');
  assert.equal(recalled.length, 1, 'exactly the preference — the project memory must stay out');
  assert.equal(recalled[0].text, 'I prefer beginner-friendly explanations');
});

test('S2. the WHYspace project memory is recalled for "How should I improve its architecture?" (§6)', () => {
  const memories = [
    approvedMemory('The user is developing WHYspace, a local-first AI platform.', 'project', 2),
    approvedMemory('I prefer concise answers', 'preference', 1)
  ];
  const recalled = selectRelevantMemories(memories, 'How should I improve its architecture?');
  assert.equal(recalled.length, 1, 'exactly the project memory — the preference stays out');
  assert.match(recalled[0].text, /WHYspace/);
});

test('S3. unrelated prompts inject nothing after the §6 lexicon additions (§10.2)', () => {
  const memories = [
    approvedMemory('I prefer beginner-friendly explanations', 'preference', 3),
    approvedMemory('The user is developing WHYspace, a local-first AI platform.', 'project', 2),
    approvedMemory('I am HUNAIN', 'knowledge', 1)
  ];
  assert.equal(selectRelevantMemories(memories, 'Can you write a poem about the ocean?').length, 0);
  assert.equal(selectRelevantMemories(memories, 'What is the capital of France?').length, 0);
  // A refactor question pulls the PROJECT memory only, never everything.
  assert.deepEqual(
    selectRelevantMemories(memories, 'Should we refactor the codebase architecture?').map((memory) => memory.text),
    ['The user is developing WHYspace, a local-first AI platform.']
  );
});
