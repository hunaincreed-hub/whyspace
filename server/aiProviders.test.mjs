// Provider resolution + local model discovery tests for WHYspace.
// Pure logic only: no network, no secrets, and nothing here may ever print
// a key value. Cloud providers (Google Gemini, Groq) have their own dedicated
// test files — server/gemini.test.mjs and server/groq.test.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SELECTABLE_PROVIDERS,
  createLocalModelLister,
  resolveRequestedModel,
  resolveRequestedProvider
} from './aiProviders.mjs';

// --- provider selection -----------------------------------------------------

test('the selectable providers are exactly local Ollama, Gemini, and Groq', () => {
  assert.deepEqual([...SELECTABLE_PROVIDERS], ['ollama', 'gemini', 'groq']);
  // The removed cloud provider must never come back through this list.
  assert.equal(SELECTABLE_PROVIDERS.includes('ollama-cloud'), false);
});

test('a requested provider is honoured only when it is on the allowlist', () => {
  const allowlist = ['ollama', 'gemini', 'groq'];
  assert.equal(resolveRequestedProvider('gemini', 'ollama', allowlist), 'gemini');
  assert.equal(resolveRequestedProvider(' GEMINI ', 'ollama', allowlist), 'gemini', 'trim + case are normalised');
  assert.equal(resolveRequestedProvider('groq', 'ollama', allowlist), 'groq');
  assert.equal(resolveRequestedProvider('ollama', 'gemini', allowlist), 'ollama');
  // The removed provider is rejected by the same allowlist rule.
  assert.equal(resolveRequestedProvider('ollama-cloud', 'ollama', allowlist), 'ollama', 'a removed provider falls back to local');
});

test('an unknown or missing provider falls back to the configured default, never to a guess', () => {
  const allowlist = ['ollama', 'gemini'];
  assert.equal(resolveRequestedProvider(undefined, 'ollama', allowlist), 'ollama');
  assert.equal(resolveRequestedProvider('', 'gemini', allowlist), 'gemini');
  assert.equal(resolveRequestedProvider('evil-provider', 'gemini', allowlist), 'gemini');
  assert.equal(resolveRequestedProvider('evil-provider', 'not-a-provider', allowlist), 'ollama', 'an invalid default resolves to local');
  assert.equal(resolveRequestedProvider(undefined, 'groq', ['groq']), 'groq', 'legacy boot providers stay reachable');
});

// --- per-request model selection (Phase 2) ----------------------------------

test('an empty model request means "this provider’s configured default", marked as implicit', () => {
  const resolved = resolveRequestedModel('', 'qwen2.5:3b');
  assert.equal(resolved.ok, true);
  assert.equal(resolved.model, 'qwen2.5:3b');
  assert.equal(resolved.explicit, false, 'a client with no selection is not making an explicit choice');
});

test('an explicit model name is trimmed and used verbatim', () => {
  const resolved = resolveRequestedModel('  llama3.2:1b  ', 'qwen2.5:3b');
  assert.deepEqual(resolved, { ok: true, model: 'llama3.2:1b', explicit: true });
  assert.deepEqual(resolveRequestedModel('openai/gpt-oss-20b', 'x'), { ok: true, model: 'openai/gpt-oss-20b', explicit: true });
  assert.deepEqual(resolveRequestedModel('qwen2.5:3b@latest', 'x'), { ok: true, model: 'qwen2.5:3b@latest', explicit: true });
  assert.deepEqual(resolveRequestedModel('gemini-2.5-flash', 'x'), { ok: true, model: 'gemini-2.5-flash', explicit: true });
});

test('an invalid model name is rejected outright and never replaced by another model', () => {
  const invalid = [
    'bad model',
    'model with spaces',
    '-leading-dash',
    'x'.repeat(121),
    '<script>alert(1)</script>',
    'name;drop',
    '../../etc/passwd'
  ];
  for (const candidate of invalid) {
    const resolved = resolveRequestedModel(candidate, 'qwen2.5:3b');
    assert.equal(resolved.ok, false, `${candidate} must be rejected`);
    assert.equal(resolved.code, 'AI_MODEL_INVALID');
    assert.notEqual(resolved.model, 'qwen2.5:3b', 'rejection must never fall back to another model');
    assert.match(resolved.message || resolved.error, /model/i);
  }
});

test('with no configured fallback, an empty request fails instead of guessing a model', () => {
  const resolved = resolveRequestedModel('', '');
  assert.equal(resolved.ok, false);
  assert.equal(resolved.code, 'AI_MODEL_INVALID');
});

// --- model discovery ---------------------------------------------------------

test('the local lister reads the official tag list, sorts it, and honours the cache', async () => {
  let calls = 0;
  let clock = 1_000;
  const lister = createLocalModelLister({
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      return { ok: true, status: 200, json: async () => ({ models: [{ name: 'b-model' }, { name: 'a-model' }] }) };
    }
  });

  const first = await lister();
  assert.equal(first.status, 'ONLINE');
  assert.equal(first.count, 2);
  assert.deepEqual(first.models.map((entry) => entry.name), ['a-model', 'b-model']);

  await lister();
  assert.equal(calls, 1, 'rendering settings twice does not re-read the daemon');

  await lister({ refresh: true });
  assert.equal(calls, 2, 'an explicit refresh bypasses the cache');

  clock += 16_000;
  await lister();
  assert.equal(calls, 3, 'the success TTL expires on its own');
});

test('local discovery failures are cached only briefly, so starting Ollama self-corrects', async () => {
  let calls = 0;
  let failing = true;
  let clock = 1_000;
  const lister = createLocalModelLister({
    ttlMs: 15_000,
    failureTtlMs: 5_000,
    now: () => clock,
    fetchImpl: async () => {
      calls += 1;
      if (failing) throw new Error('ECONNREFUSED');
      return { ok: true, status: 200, json: async () => ({ models: [{ name: 'qwen2.5:3b' }] }) };
    }
  });

  const offline = await lister();
  assert.equal(offline.status, 'OFFLINE');
  assert.equal(offline.code, 'OLLAMA_OFFLINE');
  assert.deepEqual(offline.models, []);

  await lister();
  assert.equal(calls, 1, 'the failure is cached too');

  clock += 4_000;
  await lister();
  assert.equal(calls, 1, 'inside the short failure window');

  failing = false;
  clock += 2_000;
  const online = await lister();
  assert.equal(online.status, 'ONLINE');
  assert.equal(calls, 2, 'a fixed daemon is picked up promptly');
});
