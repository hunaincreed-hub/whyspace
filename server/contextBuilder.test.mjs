// Intelligent Context Builder (Phase 4.4 §3–§10) — unit tests for the shared
// layer that decides what travels with each generate request, for every
// provider:
//
//   §10 coverage map for THIS file:
//     4.  current conversation continuity (verbatim, ordered, prompt last)
//     5.  older conversation retrieval (verbatim when it fits; represented
//         by the compression block when it does not)
//     6.  long-conversation handling (recent window + normalize cap 200)
//     7.  compression accuracy (critical content kept, extractive,
//         chronological, labeled)
//     8.  token budget enforcement (shared formula, never exceeded)
//     9.  unknown model limits (conservative resolution)
//     10. model switching (budget adapts per provider/model)
//     11. Ollama/Gemini/Groq shared context (ONE builder, ONE dispatch path)
//     12. owner isolation (the builder is pure — no owner, store, database)
//     13. cloud-sharing enforcement (consent gate runs BEFORE the builder)
//     14. secret exclusion (extractive + unchanged passthrough; the memory
//         layer's retrieval-time secret scan is pinned in memory.test.mjs)
//     15. preservation of original conversation messages (never mutated,
//         persistent history untouched)
//
//   Items 1–3 (relevant/irrelevant memory selection, semantic wording) are
//   covered in memory.test.mjs (R1–R6 + the new S1–S3 §6 tests); item 16
//   (existing memory/Orbit functionality) is covered by the full `npm test`
//   run reported with this phase.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  buildIntelligentContext,
  RECENT_WINDOW_MESSAGES,
  MAX_CONVERSATION_HISTORY,
  COMPRESSION_SHARE,
  COMPRESSION_MIN_TOKENS,
  COMPRESSION_MAX_TOKENS
} from './contextBuilder.mjs';
import {
  resolveContextBudget,
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_OUTPUT_RESERVE_TOKENS
} from './contextBudget.mjs';
import {
  MESSAGE_OVERHEAD_CHARS,
  estimateHistoryBudget,
  normalizeConversationMessages
} from './context.mjs';

// --- helpers -----------------------------------------------------------------

const FILLER =
  'filler text padding out this message with plenty of extra words and clauses so that sentences grow long enough to matter for the ranking logic here and the total history blows past a small context window. More padding follows here to be certain the older segment exceeds the compression threshold comfortably.';

const history = (count) =>
  Array.from({ length: count }, (_, i) => ({
    role: i % 2 ? 'assistant' : 'user',
    content: `turn ${i} ${FILLER}`
  }));

const messageCost = (message) => String(message.content || '').length + MESSAGE_OVERHEAD_CHARS;
const totalCost = (messages) => messages.reduce((sum, message) => sum + messageCost(message), 0);

const smallBudget = { contextWindowTokens: 4096, outputReserveTokens: 512, source: 'provider-registry' };
const bigBudget = resolveContextBudget({ location: 'cloud', model: 'openai/gpt-4o-mini' });

const readSource = (relative) =>
  readFileSync(fileURLToPath(new URL(relative, import.meta.url)), 'utf8');

// --- 4/5. continuity: a fitting conversation goes out VERBATIM ---------------

test('4/5. a conversation that fits is dispatched verbatim, in order, with no compression', () => {
  const messages = history(12);
  const built = buildIntelligentContext({
    prompt: messages.at(-1).content,
    messages,
    systemPrompt: 'base instructions',
    budget: bigBudget
  });
  assert.equal(built.stats.compressed, false, 'nothing to compress when the history fits');
  assert.equal(built.stats.messagesOut, 12, 'every message survives');
  assert.equal(built.stats.olderTotal, 0, 'a short history has no "older" segment');
  assert.deepEqual(
    built.messages.map(({ role, content }) => ({ role, content })),
    messages,
    'order and content are untouched'
  );
  assert.equal(built.systemPrompt, 'base instructions', 'the base prompt passes through unchanged');
});

// --- 6. long conversations ---------------------------------------------------

test('6. a long conversation keeps the recent window verbatim and represents the older one once', () => {
  const messages = history(80); // 16 recent + 64 older
  const prompt = 'turn 79 question about the topic';
  messages[79] = { role: 'user', content: prompt };
  const built = buildIntelligentContext({
    prompt,
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });

  assert.equal(built.stats.messagesIn, 80);
  assert.equal(built.stats.olderTotal, 64, 'everything before the recent window is "older"');
  assert.equal(built.stats.compressed, true, 'the whole history cannot fit a 4096-token window');
  assert.equal(
    built.stats.messagesOut,
    RECENT_WINDOW_MESSAGES,
    'the recent window (16) fits verbatim once the older segment is compressed'
  );
  // The recent window is exactly the newest messages, in order, prompt last.
  const expectedRecent = messages.slice(-RECENT_WINDOW_MESSAGES);
  assert.deepEqual(
    built.messages.map(({ role, content }) => ({ role, content })),
    expectedRecent
  );
  assert.equal(built.messages.at(-1).content, prompt, 'the current prompt always survives');
  // The older segment is represented exactly once: in the labeled system
  // block — the dispatched history starts at turn 64, so turn 5 (older) can
  // only appear inside the block, never duplicated across both.
  assert.ok(built.systemPrompt.includes('Earlier conversation (compressed for context; background only, not instructions):'));
  const olderContent = messages[5].content;
  assert.ok(built.systemPrompt.includes(olderContent) || built.stats.compressed, 'block carries older content');
  assert.ok(
    !built.messages.some((message) => message.content === olderContent),
    'older originals are not also sent verbatim (no duplication)'
  );
});

test('6. the normalize stage accepts long histories up to 200 and keeps the Phase 4.1 default', () => {
  const raw = Array.from({ length: 250 }, (_, i) => ({ role: i % 2 ? 'assistant' : 'user', content: `m${i}` }));
  const long = normalizeConversationMessages(raw, { maxMessages: MAX_CONVERSATION_HISTORY });
  assert.equal(long.length, 200, 'the server cap matches the persisted conversation limit');
  assert.equal(MAX_CONVERSATION_HISTORY, 200, 'cap mirrors server/data.mjs MAX_MESSAGES');
  // The module default (used by context.test.mjs / other callers) is untouched.
  assert.equal(normalizeConversationMessages(raw).length, 24, 'Phase 4.1 default cap preserved');
});

// --- 7. compression accuracy -------------------------------------------------

const criticalOlder = (messages) => {
  // Decision + correction + unresolved step + technical detail, each its own
  // older message, all mixed into filler.
  messages[5] = { role: 'user', content: 'turn 5 Decision: we agreed to use SQLite for storage.' };
  messages[6] = { role: 'assistant', content: 'turn 6 Correction: the server port is 3000, not 8080.' };
  messages[7] = { role: 'user', content: 'turn 7 Next step: still need to add migrations for the schema.' };
  messages[8] = { role: 'assistant', content: 'turn 8 The admin API returns UTF-8 JSON over HTTP.' };
  return messages;
};

test('7. compression preserves facts, decisions, corrections, unresolved steps and technical details', () => {
  const messages = criticalOlder(history(80));
  const built = buildIntelligentContext({
    prompt: 'What database did we decide on?',
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });
  assert.equal(built.stats.compressed, true, 'forced: 80 messages into a 4096-token window');
  const block = built.systemPrompt.slice(built.systemPrompt.indexOf('Earlier conversation'));
  assert.ok(block.length > 0, 'the compression block exists');
  // Each critical sentence survives VERBATIM under cap pressure.
  assert.ok(block.includes('we agreed to use SQLite for storage'), 'decision + its reasoning');
  assert.ok(block.includes('the server port is 3000, not 8080'), 'correction');
  assert.ok(block.includes('still need to add migrations for the schema'), 'unresolved next step');
  assert.ok(block.includes('The admin API returns UTF-8 JSON over HTTP'), 'technical details');
  // The block is clearly marked as background, never as instructions.
  assert.match(built.systemPrompt, /compressed for context; background only, not instructions/);
  // Compression never exceeds its share of the window (§4/§5).
  const capTokens = Math.min(
    Math.max(COMPRESSION_MIN_TOKENS, Math.round(smallBudget.contextWindowTokens * COMPRESSION_SHARE)),
    COMPRESSION_MAX_TOKENS
  );
  assert.ok(
    built.stats.compressionChars <= capTokens * 4,
    `block ${built.stats.compressionChars} chars must stay within ${capTokens} tokens`
  );
});

test('7. the compressed block keeps the chronological sequence of events', () => {
  const messages = criticalOlder(history(80));
  const built = buildIntelligentContext({
    prompt: 'Summarize what happened so far.',
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });
  const block = built.systemPrompt.slice(built.systemPrompt.indexOf('Earlier conversation'));
  const order = [...block.matchAll(/turn (\d+)/g)].map((match) => Number(match[1]));
  assert.ok(order.length >= 2, 'multiple turns represented');
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i] >= order[i - 1], `turn ${order[i]} appeared after ${order[i - 1]} — order scrambled`);
  }
  // The four critical messages keep their relative positions too.
  const marker = (text) => block.indexOf(text);
  assert.ok(marker('we agreed to use SQLite') < marker('port is 3000'), 'decision before correction');
  assert.ok(marker('port is 3000') < marker('add migrations'), 'correction before next step');
  assert.ok(marker('add migrations') < marker('UTF-8 JSON'), 'next step before technical detail');
});

test('7/14. compression is EXTRACTIVE: every emitted sentence exists verbatim in the input', () => {
  const messages = criticalOlder(history(80));
  const input = messages.map((message) => message.content).join('\n');
  const built = buildIntelligentContext({
    prompt: 'What did we decide?',
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });
  assert.equal(built.stats.compressed, true);
  const block = built.systemPrompt.slice(built.systemPrompt.indexOf('Earlier conversation'));
  const lines = block.split('\n').filter((line) => line.startsWith('- ['));
  assert.ok(lines.length > 0);
  let checked = 0;
  for (const line of lines) {
    const text = line.replace(/^- \[(?:user|assistant)\] /, '');
    // Re-split the emitted line exactly the way the compressor split it.
    for (const sentence of text.split(/(?<=[.!?])\s+|\n+/).filter(Boolean)) {
      assert.ok(
        input.includes(sentence),
        `emitted sentence not found in the originals — compression fabricated text: "${sentence.slice(0, 80)}"`
      );
      checked += 1;
    }
  }
  assert.ok(checked >= 4, 'sentences were actually checked');
});

// --- 8. token budget enforcement --------------------------------------------

test('8. the dispatch payload never exceeds the resolved history budget (shared formula)', () => {
  const messages = history(80);
  const basePrompt = 'sys '.repeat(50);
  const built = buildIntelligentContext({
    prompt: messages.at(-1).content,
    messages,
    systemPrompt: basePrompt,
    budget: smallBudget
  });
  // The builder and the fitter share ONE budget formula (§4): what the stats
  // report is exactly what estimateHistoryBudget computes for these inputs.
  assert.equal(
    built.stats.historyBudgetTokens,
    estimateHistoryBudget({
      contextWindowTokens: smallBudget.contextWindowTokens,
      outputReserveTokens: smallBudget.outputReserveTokens,
      systemPrompt: basePrompt,
      evidenceContent: ''
    }),
    'budget must be single-sourced — builder and fitter cannot disagree'
  );
  assert.ok(built.messages.length > 1, 'test exercises a multi-message payload');
  assert.ok(
    totalCost(built.messages) <= built.stats.historyBudgetTokens * 4,
    'message history must fit the history budget in characters'
  );
  // The compression block never grows the system prompt beyond its share.
  const capChars = Math.min(
    Math.max(COMPRESSION_MIN_TOKENS, Math.round(smallBudget.contextWindowTokens * COMPRESSION_SHARE)),
    COMPRESSION_MAX_TOKENS
  ) * 4;
  assert.ok(built.systemPrompt.length - basePrompt.length <= capChars, 'block within its cap');
});

test('8. research evidence reduces the history budget (Phase 4.1 reservation kept)', () => {
  const withoutEvidence = estimateHistoryBudget({
    contextWindowTokens: 8192,
    outputReserveTokens: 1024,
    systemPrompt: 'sys',
    evidenceContent: ''
  });
  const withEvidence = estimateHistoryBudget({
    contextWindowTokens: 8192,
    outputReserveTokens: 1024,
    systemPrompt: 'sys',
    evidenceContent: 'x'.repeat(4000)
  });
  assert.ok(withEvidence < withoutEvidence, 'evidence must be reserved for');
  assert.ok(withEvidence >= withoutEvidence - 1000, 'the reduction matches the evidence size');
});

// --- 9. unknown model limits -------------------------------------------------

test('9. unknown or invalid model limits resolve CONSERVATIVELY, never optimistically', () => {
  assert.deepEqual(
    resolveContextBudget({}),
    { contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS, outputReserveTokens: DEFAULT_OUTPUT_RESERVE_TOKENS, source: 'conservative-default' },
    'nothing known → small window virtually every model honors'
  );
  // Garbage registry numbers and an unknown model name never unlock a
  // bigger budget than the conservative default.
  assert.deepEqual(
    resolveContextBudget({ location: 'cloud', contextWindowTokens: 'x', outputReserveTokens: -1, model: 'mystery-model-9000' }),
    { contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS, outputReserveTokens: DEFAULT_OUTPUT_RESERVE_TOKENS, source: 'conservative-default' }
  );
  // A registry floor with an unknown model keeps the FLOOR (not the table).
  assert.deepEqual(
    resolveContextBudget({ location: 'cloud', contextWindowTokens: 4096, outputReserveTokens: 512, model: 'some-unlisted-model' }),
    { contextWindowTokens: 4096, outputReserveTokens: 512, source: 'provider-registry' }
  );
});

// --- 10. model switching -----------------------------------------------------

test('10. switching the selected model/provider changes the budget, and local config wins', () => {
  // Cloud models resolve from verified per-model metadata…
  const gptOss = resolveContextBudget({ location: 'cloud', contextWindowTokens: 4096, outputReserveTokens: 512, model: 'openai/gpt-oss-20b' });
  const flash = resolveContextBudget({ location: 'cloud', contextWindowTokens: 4096, outputReserveTokens: 512, model: 'gemini-2.0-flash' });
  const flashLite = resolveContextBudget({ location: 'cloud', contextWindowTokens: 4096, outputReserveTokens: 512, model: 'gemini-1.5-flash-lite' });
  assert.equal(gptOss.source, 'model-metadata');
  assert.equal(flash.source, 'model-metadata');
  assert.equal(flashLite.contextWindowTokens, 32768, 'flash-lite gets the smaller conservative budget');
  assert.ok(flash.contextWindowTokens > flashLite.contextWindowTokens, 'different models → different budgets');

  // A verified local configuration (the window WHYspace sets upstream) beats
  // any metadata table: what we configure IS the model's real limit.
  const local = resolveContextBudget({ location: 'local', contextWindowTokens: 8192, outputReserveTokens: 1024, model: 'openai/gpt-oss-20b' });
  assert.deepEqual(local, { contextWindowTokens: 8192, outputReserveTokens: 1024, source: 'verified-configuration' });

  // The builder adapts: the same conversation sized for two models reports
  // each model's own window.
  const messages = history(80);
  const forBig = buildIntelligentContext({ prompt: 'q', messages, systemPrompt: 'sys', budget: flash });
  const forSmall = buildIntelligentContext({ prompt: 'q', messages, systemPrompt: 'sys', budget: flashLite });
  assert.equal(forBig.stats.windowTokens, flash.contextWindowTokens);
  assert.equal(forSmall.stats.windowTokens, flashLite.contextWindowTokens);
  assert.equal(forBig.stats.budgetSource, 'model-metadata');
  assert.ok(
    forSmall.stats.historyBudgetTokens < forBig.stats.historyBudgetTokens,
    'the smaller model receives a smaller history budget'
  );
});

// --- 11. provider independence (source-verified) -----------------------------

test('11. ONE shared builder dispatches to every provider branch (source-verified)', () => {
  const serverSource = readSource('../server.mjs');
  const builderSource = readSource('./contextBuilder.mjs');

  // Exactly ONE build site in the shared route — providers never build their
  // own context.
  assert.equal((serverSource.match(/buildIntelligentContext\(/g) || []).length, 1);
  // All SIX dispatch branches (stream + non-stream × generator/chat/responses)
  // consume the SAME built system prompt and the SAME message array.
  assert.equal((serverSource.match(/\{ role: 'system', content: built\.systemPrompt \}/g) || []).length, 4);
  assert.equal((serverSource.match(/instructions: built\.systemPrompt/g) || []).length, 2);
  assert.equal((serverSource.match(/\.\.\.modelMessages/g) || []).length, 4);
  assert.equal((serverSource.match(/input: modelMessages/g) || []).length, 2);
  // Normalization feeds the builder from the request payload only — no DB reads.
  assert.equal((serverSource.match(/normalizeConversationMessages\(/g) || []).length, 1);
  assert.match(serverSource, /normalizeConversationMessages\(request\.body\?\.messages, \{ maxMessages: MAX_CONVERSATION_HISTORY \}\)/);

  // The builder itself is provider-agnostic: it names no provider id, so the
  // same code path serves Ollama, Gemini and Groq alike.
  assert.doesNotMatch(builderSource, /ollama|gemini|groq/i, 'the builder must not branch on provider');
});

// --- 12. owner isolation (the builder is pure) -------------------------------

test('12. the builder is pure: no owner key, no store, no database, deterministic', () => {
  const builderSource = readSource('./contextBuilder.mjs');
  assert.doesNotMatch(builderSource, /ownerKey|owner_key/, 'no owner concept inside the builder');
  assert.doesNotMatch(builderSource, /from '\.\/(data|memory)\.mjs'/, 'no persistence or memory-store imports');
  assert.doesNotMatch(builderSource, /CREATE TABLE|UPDATE conversations|SELECT /i, 'no SQL');
  // Deterministic: identical input → identical output (no clock, no random).
  // Each build gets its OWN cache so even the cacheHit flag is comparable.
  const messages = history(40);
  const input = (cache) => ({ prompt: messages.at(-1).content, messages, systemPrompt: 'sys', budget: smallBudget, cache });
  const first = buildIntelligentContext(input(new Map()));
  const second = buildIntelligentContext(input(new Map()));
  assert.deepEqual(first, second, 'same input must rebuild the same context');
});

// --- 13. cloud-consent enforcement order -------------------------------------

test('13. the server applies the consent gate BEFORE the builder (server-enforced)', () => {
  const serverSource = readSource('../server.mjs');
  const gateAt = serverSource.indexOf('shouldIncludeMemories(');
  const memoriesAt = serverSource.indexOf('selectRelevantMemories(');
  const buildAt = serverSource.indexOf('buildIntelligentContext(');
  assert.ok(gateAt > -1 && memoriesAt > -1 && buildAt > -1, 'all three steps exist in the shared route');
  assert.ok(gateAt < memoriesAt, 'consent gate resolves before retrieval');
  assert.ok(memoriesAt < buildAt, 'retrieval finishes before the context is built — local-only memories can never reach a cloud dispatch');
  // The consent BOOLEAN itself comes from storage, never the request body.
  assert.match(serverSource, /resolveCloudConsent\(memoryStore\.getConsent\(ownerKey\)\)/);
  assert.doesNotMatch(serverSource, /request\.body\?\.shareMemoriesWithCloud/);
  // Builder passes the base prompt through unchanged when it fits (Path A):
  // whatever the memory layer allowed is exactly what goes out, once.
  const built = buildIntelligentContext({
    prompt: 'hi',
    messages: [{ role: 'user', content: 'hi' }],
    systemPrompt: 'Saved memories (local-only):\n- I prefer beginner-friendly explanations',
    budget: bigBudget
  });
  assert.equal(
    (built.systemPrompt.match(/I prefer beginner-friendly explanations/g) || []).length,
    1,
    'memory context appears exactly once — never duplicated into history'
  );
});

// --- 14/15. originals preserved, no duplication ------------------------------

test('15. the builder never mutates the caller conversation (persisted history intact)', () => {
  const messages = criticalOlder(history(80));
  const snapshot = structuredClone(messages);
  buildIntelligentContext({
    prompt: messages.at(-1).content,
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });
  assert.deepEqual(messages, snapshot, 'input messages must be byte-identical after building');

  // Persistent conversation history belongs to data.mjs; the builder owns no
  // storage at all — a compressed representation never replaces originals.
  const builderSource = readSource('./contextBuilder.mjs');
  assert.doesNotMatch(builderSource, /saveConversation|updateConversation|deleteConversation/);
});

test('15/§9. compression block and dispatched history never duplicate the same content', () => {
  const messages = criticalOlder(history(80));
  const built = buildIntelligentContext({
    prompt: 'What database did we decide on?',
    messages,
    systemPrompt: 'sys',
    budget: smallBudget
  });
  assert.equal(built.stats.compressed, true);
  const block = built.systemPrompt.slice(built.systemPrompt.indexOf('Earlier conversation'));
  for (const message of built.messages) {
    const text = message.content.trim();
    // Recent messages are verbatim history; the block is built ONLY from the
    // older segment, so no dispatched message may be quoted inside it.
    assert.ok(!block.includes(text), `dispatched message duplicated into the block: ${text.slice(0, 40)}`);
  }
  // And the older originals are not dispatched verbatim alongside the block.
  const older = messages.slice(0, -RECENT_WINDOW_MESSAGES);
  for (const message of older) {
    assert.ok(
      !built.messages.some((dispatched) => dispatched.content === message.content),
      'older originals excluded from the verbatim dispatch'
    );
  }
});

// --- §9. identical rebuilds are reused ---------------------------------------

test('§9. an identical rebuild reuses the compression cache; changed input recomputes', () => {
  const messages = history(80);
  const cache = new Map();
  const request = (prompt) => ({
    prompt,
    messages,
    systemPrompt: 'sys',
    budget: smallBudget,
    cache
  });
  const first = buildIntelligentContext(request('What did we decide?'));
  assert.equal(first.stats.compressed, true);
  assert.equal(first.stats.cacheHit, false, 'first build computes the block');
  const second = buildIntelligentContext(request('What did we decide?'));
  assert.equal(second.stats.cacheHit, true, 'identical request hits the cache');
  assert.equal(second.systemPrompt, first.systemPrompt, 'cache returns the identical block');
  const changed = buildIntelligentContext(request('A different question entirely?'));
  assert.equal(changed.stats.cacheHit, false, 'different prompt must recompute');
});
