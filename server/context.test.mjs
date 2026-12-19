// Conversation Context Engine (Phase 4.1) — unit tests for the two stages
// that decide which prior messages travel with a generate request:
//
//   1. normalizeConversationMessages — structural cleanup, duplicate-injection
//      guard, recency cap (parity with the pre-4.1 filter + .slice(-24)).
//   2. fitMessagesToContextBudget    — drop the OLDEST messages until the
//      history fits the selected model's context window; never drop the
//      current prompt.
//
// The budget numbers come from the provider registry (contextWindowTokens /
// outputReserveTokens). This module must stay provider-agnostic: the final
// test pins that it names no provider id at all.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  estimateTokens,
  estimateHistoryBudget,
  normalizeConversationMessages,
  fitMessagesToContextBudget
} from './context.mjs';

// --- Stage 1: normalize -----------------------------------------------------

test('normalize keeps only non-empty user/assistant text, trimmed', () => {
  const normalized = normalizeConversationMessages([
    { role: 'user', content: '  hello  ' },
    { role: 'assistant', content: 'hi there' },
    { role: 'system', content: 'injected system instruction' },
    { role: 'tool', content: 'tool output' },
    { role: 'user', content: '   ' },
    { role: 'user', content: '' },
    { role: 'user', content: 42 },
    null,
    undefined
  ]);
  assert.deepEqual(normalized, [
    { role: 'user', content: 'hello' },
    { role: 'assistant', content: 'hi there' },
    { role: 'user', content: '42' }
  ]);
});

test('normalize collapses consecutive duplicate messages but keeps spaced repeats', () => {
  const normalized = normalizeConversationMessages([
    { role: 'user', content: 'hi' },
    { role: 'user', content: 'hi' },            // double-injected: collapsed
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'hi' },            // legitimate re-ask: kept
    { role: 'assistant', content: 'hello' },
    { role: 'assistant', content: 'hello' }     // double-injected: collapsed
  ]);
  assert.deepEqual(normalized, [
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' },
    { role: 'user', content: 'hi' },
    { role: 'assistant', content: 'hello' }
  ]);
});

test('normalize keeps only the most recent 24 messages (pre-4.1 parity)', () => {
  const raw = Array.from({ length: 40 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `message ${index}`
  }));
  const normalized = normalizeConversationMessages(raw);
  assert.equal(normalized.length, 24);
  assert.equal(normalized[0].content, 'message 16');
  assert.equal(normalized.at(-1).content, 'message 39');
});

test('normalize returns an empty array for non-array input', () => {
  assert.deepEqual(normalizeConversationMessages(undefined), []);
  assert.deepEqual(normalizeConversationMessages(null), []);
  assert.deepEqual(normalizeConversationMessages('messages'), []);
  assert.deepEqual(normalizeConversationMessages({ role: 'user', content: 'x' }), []);
});

// --- Stage 2: fit ------------------------------------------------------------

const tailCost = (messages) =>
  messages.reduce((total, message) => total + message.content.length + 16, 0);

test('fit keeps every message when the history already fits the budget', () => {
  const history = [
    { role: 'user', content: 'What is photosynthesis?' },
    { role: 'assistant', content: 'Plants convert light into chemical energy.' },
    { role: 'user', content: 'And in one sentence?' },
    { role: 'assistant', content: 'Light becomes sugar.' },
    { role: 'user', content: 'Thanks.' }
  ];
  const fitted = fitMessagesToContextBudget(history, {
    contextWindowTokens: 131072,
    outputReserveTokens: 1024,
    systemPrompt: 'You are WHYspace.'
  });
  assert.deepEqual(fitted, history);
});

test('fit drops the oldest messages first and keeps a contiguous recent tail', () => {
  const history = Array.from({ length: 60 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `turn ${index} ${'x'.repeat(300)}`
  }));
  const fitted = fitMessagesToContextBudget(history, {
    contextWindowTokens: 4096,
    outputReserveTokens: 512,
    systemPrompt: 's'.repeat(1756)
  });
  assert.ok(fitted.length > 0 && fitted.length < history.length, 'must trim but keep something');
  // Contiguous suffix: order preserved, only the head removed.
  const expectedHead = history.length - fitted.length;
  assert.deepEqual(fitted, history.slice(expectedHead));
  // The current prompt (last message) always survives.
  assert.equal(fitted.at(-1).content, history.at(-1).content);
  // Fitted history stays inside the computed character budget:
  // window - (system + evidence + output reserve + 10% margin), in chars.
  const reservedChars = (estimateTokens('s'.repeat(1756)) + 0 + 512 + Math.ceil(4096 * 0.1)) * 4;
  assert.ok(tailCost(fitted) <= 4096 * 4 - reservedChars, 'history must fit the token budget');
});

test('fit always keeps the current prompt even when it alone exceeds the budget', () => {
  const fitted = fitMessagesToContextBudget([
    { role: 'user', content: 'old question ' + 'x'.repeat(5000) },
    { role: 'user', content: 'current question ' + 'y'.repeat(600) }
  ], {
    // Pathologically small window: reserves alone exceed it.
    contextWindowTokens: 1,
    outputReserveTokens: 512
  });
  assert.equal(fitted.length, 1);
  assert.equal(fitted[0].content, 'current question ' + 'y'.repeat(600));
});

test('fit falls back to a safe default window for missing or invalid budgets', () => {
  const history = Array.from({ length: 80 }, (_, index) => ({
    role: index % 2 === 0 ? 'user' : 'assistant',
    content: `entry ${index} ${'z'.repeat(400)}`
  }));
  for (const contextWindowTokens of [undefined, null, 0, -5, 'nonsense']) {
    const fitted = fitMessagesToContextBudget(history, { contextWindowTokens });
    assert.ok(fitted.length > 0 && fitted.length < history.length,
      `invalid budget ${String(contextWindowTokens)} must use the safe default`);
    assert.equal(fitted.at(-1).content, history.at(-1).content);
  }
});

test('fit returns an empty array for empty or non-array input', () => {
  assert.deepEqual(fitMessagesToContextBudget([], { contextWindowTokens: 4096 }), []);
  assert.deepEqual(fitMessagesToContextBudget(undefined, { contextWindowTokens: 4096 }), []);
  assert.deepEqual(fitMessagesToContextBudget(null, { contextWindowTokens: 4096 }), []);
});

// --- Pipeline: both stages together -----------------------------------------

test('pipeline: normalize then fit yields a deduplicated, bounded, prompt-first-safe context', () => {
  const raw = [];
  for (let index = 0; index < 70; index += 1) {
    raw.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `turn ${index} ${'x'.repeat(250)}` });
    if (index % 10 === 0) raw.push({ role: index % 2 === 0 ? 'user' : 'assistant', content: `turn ${index} ${'x'.repeat(250)}` });
  }
  const prompt = { role: 'user', content: 'final follow-up question' };
  raw.push(prompt, { ...prompt }); // double-injected current prompt

  const normalized = normalizeConversationMessages(raw);
  const fitted = fitMessagesToContextBudget(normalized, {
    contextWindowTokens: 4096,
    outputReserveTokens: 512,
    systemPrompt: 's'.repeat(1756)
  });

  assert.ok(fitted.length <= 24, 'recency cap applies before the budget');
  assert.equal(fitted.at(-1).content, prompt.content, 'prompt survives');
  assert.equal(fitted.filter((message) => message.content === prompt.content).length, 1,
    'injected duplicate prompt reaches the model once');
  for (let index = 1; index < fitted.length; index += 1) {
    const previous = fitted[index - 1];
    const current = fitted[index];
    assert.ok(!(previous.role === current.role && previous.content === current.content),
      'no consecutive duplicates after fitting');
  }
});

// --- Provider independence ---------------------------------------------------

test('context module names no provider id (registry-driven budgets only)', () => {
  const source = readFileSync(fileURLToPath(new URL('./context.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(source, /ollama|gemini|groq/i,
    'budgets must arrive via registry options, never via hardcoded provider ids');
});

// --- Phase 5: research-request history at the 8192 default ------------------

test('a research request budgets real conversation history at the 8192 window (Phase 5)', () => {
  // Real sizes measured from the live system: WHYspace system prompt +
  // runtime context + research instructions + memory block ≈ 3131 chars;
  // evidence = 8 sources with 1800-char snippets serialized as JSON.
  const systemPrompt = 's'.repeat(3131);
  const evidenceContent = JSON.stringify(Array.from({ length: 8 }, (_, index) => ({
    citation: index + 1,
    title: `Source ${index}`,
    url: `https://example.com/${index}`,
    snippet: 'e'.repeat(1800)
  })));

  // Before Phase 5 (window 4096) the same request floored at the 128-token
  // minimum — the model saw essentially no conversation history on research.
  const before = estimateHistoryBudget({
    contextWindowTokens: 4096,
    outputReserveTokens: 512,
    systemPrompt,
    evidenceContent
  });
  assert.equal(before, 128, 'the old 4096 window really did floor history at the minimum');

  // After Phase 5 (window 8192) the same request has a usable history budget.
  const after = estimateHistoryBudget({
    contextWindowTokens: 8192,
    outputReserveTokens: 512,
    systemPrompt,
    evidenceContent
  });
  assert.ok(after >= 1500, `expected a usable history budget, got ${after}`);
});
