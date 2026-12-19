import test from 'node:test';
import assert from 'node:assert/strict';
import { buildRuntimeContext, WHYSPACE_SYSTEM_PROMPT } from './personality.mjs';

test('runtime context provides authoritative model identity, current date, and research mode', () => {
  const context = buildRuntimeContext({
    provider: 'Ollama',
    model: 'qwen2.5:3b',
    searchProvider: 'Tavily',
    currentDateTime: 'Wednesday, October 7, 2026 at 12:00:00 PM GMT+5',
    knowledgeMode: 'KNOWLEDGE_ONLY'
  });
  assert.match(context, /Application: WHYspace/);
  assert.match(context, /AI provider: Ollama/);
  assert.match(context, /Model: qwen2\.5:3b/);
  assert.match(context, /Web search provider: Tavily/);
  assert.match(context, /October 7, 2026/);
  assert.match(context, /Verified training cutoff: unavailable/);
  assert.match(context, /Information mode: KNOWLEDGE_ONLY/);
  assert.match(context, /do not say or imply that web sources were checked/);
  assert.ok(context.split(/\s+/).length < 80);
});

test('system prompt carries reasoning and coding guidance (Phase 5)', () => {
  // A. Reasoning and problem-solving: staged breakdown, assumption stating,
  //    conclusion checking, and contradiction reconciliation.
  assert.match(WHYSPACE_SYSTEM_PROMPT, /break it into stages/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /state any assumptions/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /check the conclusion against the premises/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /contradict each other, reconcile them/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /never state a conclusion the reasoning does not support/);
  // D. Coding intelligence: inspect what exists first, minimal change, no
  //    invented APIs, diagnose before fixing.
  assert.match(WHYSPACE_SYSTEM_PROMPT, /read the existing code, error messages, and constraints first/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /smallest change that solves the problem/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /never invent functions, flags, or configuration/);
  assert.match(WHYSPACE_SYSTEM_PROMPT, /reason from the observed error to its likely cause step by step/);
});