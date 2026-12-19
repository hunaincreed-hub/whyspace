// Orbit Agents — model selection tests.
//
// These pin down the two things this change exists for:
//   1. Orbit runs on exactly ONE model id — `openai/gpt-oss-20b`, via the
//      existing Groq integration — in both call sites (planner + worker);
//   2. there is NO silent fallback: no Ollama/Qwen/Gemini construction
//      anywhere in Orbit's source, and an unconfigured Groq degrades to an
//      honest failure (or the honestly-labelled deterministic plan), never
//      to another model.
//
// Provider history: Orbit was originally pinned to Google's `gemma-4-31b-it`,
// but Google's free tier flapped (503/429/404) faster than a report could
// finish, so the pin moved to Groq by explicit decision. The RULES below —
// one exact id, no fallback, honest failures — are unchanged.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ORBIT_MODEL_ID,
  ORBIT_PROVIDER_ID,
  ORBIT_PROVIDER_LABEL,
  ORBIT_KEY_ENV,
  ORBIT_MAX_COMPLETION_TOKENS,
  createOrbitModel,
  orbitGenerate,
  orbitStreamGenerate,
  orbitHealthCheck,
  orbitNotConfiguredError,
  orbitTimeoutMs
} from './model.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(here, '..');

test('Orbit is pinned to the exact model id openai/gpt-oss-20b', () => {
  assert.equal(ORBIT_MODEL_ID, 'openai/gpt-oss-20b');
  assert.equal(ORBIT_PROVIDER_ID, 'groq');
  assert.equal(ORBIT_PROVIDER_LABEL, 'Groq');
  assert.equal(ORBIT_KEY_ENV, 'GROQ_API_KEY');
});

test('no Groq key means NO provider — never a substitute model', () => {
  assert.equal(createOrbitModel({ env: {} }), null, 'an empty environment builds nothing at all');
  assert.equal(createOrbitModel({ env: { OLLAMA_BASE_URL: 'http://127.0.0.1:11434', OLLAMA_MODEL: 'qwen2.5:3b' } }), null,
    'local settings can never stand in for Groq');
  assert.equal(createOrbitModel({ env: { GEMINI_API_KEY: 'someone-elses-key' } }), null,
    'another provider’s key can never stand in for Groq either');
  assert.equal(orbitNotConfiguredError().code, 'AI_PROVIDER_NOT_CONFIGURED');
});

test('with a key, the provider is the existing Groq client pinned to openai/gpt-oss-20b', () => {
  const provider = createOrbitModel({ env: { GROQ_API_KEY: 'unit-test-key' } });
  try {
    assert.ok(provider, 'a configured key yields a provider');
    assert.equal(provider.name, 'Groq', 'the EXISTING Groq integration is reused');
    assert.equal(provider.model, ORBIT_MODEL_ID);
    assert.equal(typeof provider.generate, 'function');
    assert.equal(typeof provider.generateStream, 'function');
    assert.equal(typeof provider.healthCheck, 'function');
  } finally {
    // Construction performs no I/O; nothing to close. Kept for symmetry.
  }
});

test('the configured chat default model can never leak into Orbit', () => {
  // GROQ_MODEL belongs to normal Chat. Even when it is set, Orbit keeps
  // its own id — the constant is not read from the environment at all.
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key', GROQ_MODEL: 'llama-3.3-70b-versatile' }
  });
  assert.equal(provider.model, 'openai/gpt-oss-20b');
});

test('orbitGenerate forces the model id on every call and forwards the signal', async () => {
  const seen = [];
  const fake = { generate: async (messages, options) => { seen.push({ messages, options }); return { text: 'plan' }; } };
  const messages = [{ role: 'user', content: 'goal' }];
  const signal = { aborted: false };
  const result = await orbitGenerate(fake)(messages, { signal });
  assert.equal(result.text, 'plan');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].messages, messages, 'messages pass through untouched');
  assert.equal(seen[0].options.model, ORBIT_MODEL_ID, 'the pinned model is what reaches the provider');
  assert.equal(seen[0].options.signal, signal, 'cancellation still reaches the provider');
});

test('orbitStreamGenerate drains the stream and hands back the final payload', async () => {
  const seen = [];
  const fake = {
    generateStream: (messages, options) => {
      seen.push(options.model);
      const state = { finalPayload: { text: '## Answer\nok [1]', streaming: true } };
      return {
        async *[Symbol.asyncIterator]() { yield '## Answer\n'; yield 'ok [1]'; },
        get finalPayload() { return state.finalPayload; }
      };
    }
  };
  const result = await orbitStreamGenerate(fake)([{ role: 'user', content: 'goal' }]);
  assert.equal(result.text, '## Answer\nok [1]');
  assert.deepEqual(seen, [ORBIT_MODEL_ID]);
});

// --- Phase 10: chunks are FORWARDED, not discarded ---------------------------
test('orbitStreamGenerate forwards every chunk as it arrives, in order, exactly once', async () => {
  const pieces = ['## Ans', 'wer\nHe', 'at pumps move heat [1].'];
  const forwarded = [];
  let midStream = null;
  const fake = {
    generateStream: () => {
      const state = { finalPayload: null };
      return {
        async *[Symbol.asyncIterator]() {
          yield pieces[0];
          // The FIRST piece must already be with the caller while the stream
          // is still producing — the difference between genuine streaming and
          // drain-then-return (the old behaviour that discarded every chunk).
          midStream = forwarded.slice();
          yield pieces[1];
          yield pieces[2];
          state.finalPayload = { text: pieces.join(''), streaming: true };
        },
        get finalPayload() { return state.finalPayload; }
      };
    }
  };
  const result = await orbitStreamGenerate(fake)([{ role: 'user', content: 'goal' }], {
    onChunk: (piece) => forwarded.push(piece)
  });
  assert.deepEqual(midStream, [pieces[0]], 'text reaches the caller BEFORE generation completes');
  assert.deepEqual(forwarded, pieces, 'every chunk, in generation order, no duplicates');
  assert.equal(forwarded.join(''), result.text, 'the assembled stream equals the final payload');
  assert.equal(result.text, pieces.join(''));
  assert.equal(forwarded.length, new Set(forwarded).size, 'no chunk was forwarded twice');
});

test('an empty streamed report is an error, never a saved report', async () => {
  const fake = {
    generateStream: () => ({
      async *[Symbol.asyncIterator]() { /* nothing yielded */ },
      get finalPayload() { return null; }
    })
  };
  await assert.rejects(orbitStreamGenerate(fake)([]), /empty streamed report/);
});

test('with no provider, generate and health fail honestly with the Groq code', async () => {
  await assert.rejects(orbitGenerate(null)([]), (error) => error.code === 'AI_PROVIDER_NOT_CONFIGURED');
  await assert.rejects(orbitStreamGenerate(null)([]), (error) => error.code === 'AI_PROVIDER_NOT_CONFIGURED');
  const health = await orbitHealthCheck(null)();
  assert.equal(health.status, 'OFFLINE');
  assert.equal(health.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.equal(health.keyEnv, 'GROQ_API_KEY');
  assert.equal(health.model, ORBIT_MODEL_ID);
});

test('health asks the Groq provider about openai/gpt-oss-20b and passes its verdict through', async () => {
  const asked = [];
  const fake = { healthCheck: async (options) => { asked.push(options.model); return { status: 'OFFLINE', code: 'GROQ_RATE_LIMITED', provider: 'Groq' }; } };
  const health = await orbitHealthCheck(fake)();
  assert.deepEqual(asked, [ORBIT_MODEL_ID], 'the health gate checks the SAME model the writer uses');
  assert.equal(health.status, 'OFFLINE', 'a rate limit is reported as not-ready, not as available');
  assert.equal(health.code, 'GROQ_RATE_LIMITED');
});

test('a healthy verdict is reported as ONLINE', async () => {
  const fake = { healthCheck: async () => ({ status: 'ONLINE', model: ORBIT_MODEL_ID }) };
  const health = await orbitHealthCheck(fake)();
  assert.equal(health.status, 'ONLINE');
});

test('an ONLINE listing that lacks the pinned model is downgraded to OFFLINE', async () => {
  // The /models listing can be reachable while the pinned model is gone:
  // burning a whole research run on a request that can only 404 is exactly
  // what the health gate exists to prevent.
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    healthChecker: async () => ({ status: 'ONLINE', provider: 'Groq', model: ORBIT_MODEL_ID, modelAvailable: false })
  });
  const health = await provider.healthCheck({ model: ORBIT_MODEL_ID });
  assert.equal(health.status, 'OFFLINE');
  assert.equal(health.code, 'GROQ_MODEL_NOT_FOUND');
});

// --- The Groq adapter itself (hermetic: fake OpenAI-shaped client) -----------
const fakeOpenAIClient = ({ create, calls = [] } = {}) => ({
  chat: {
    completions: {
      create: async (params, options) => {
        calls.push({ params, options });
        return create(params, options);
      }
    }
  }
});

test('adapter generate reads choices[0].message.content and pins the model', async () => {
  const calls = [];
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      calls,
      create: async () => ({ choices: [{ message: { role: 'assistant', content: '## Answer\nok [1]' } }] })
    })
  });
  const messages = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'goal' }];
  const result = await provider.generate(messages, { model: 'anything-else' });
  assert.equal(result.text, '## Answer\nok [1]');
  assert.equal(result.provider, 'Groq');
  assert.equal(result.streaming, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].params.model, ORBIT_MODEL_ID, 'the pin reaches the wire, not the caller’s model');
  assert.equal(calls[0].params.messages, messages, 'system/user messages pass through unrewritten');
});

test('adapter generate maps provider failures through toGroqProviderError', async () => {
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      create: async () => { throw Object.assign(new Error('invalid api key'), { status: 401 }); }
    })
  });
  await assert.rejects(provider.generate([{ role: 'user', content: 'x' }]), (error) => error.code === 'GROQ_UNAUTHORIZED');
});

test('adapter generateStream forwards only delta.content, in order, and assembles finalPayload', async () => {
  const calls = [];
  // OpenAI-shaped SSE parts: reasoning deltas and keep-alives carry NO
  // report text and must never reach the caller (same rule as Gemini's
  // `thought` parts).
  const parts = [
    { choices: [{ delta: { reasoning_content: 'thinking…' } }] },
    { choices: [{ delta: { content: '## Ans' } }] },
    { choices: [{ delta: {} }] },
    { choices: [{ delta: { content: 'wer\nok [1]' } }] },
    { choices: [{ delta: {}, finish_reason: 'stop' }] }
  ];
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      calls,
      create: async () => (async function* () { for (const part of parts) yield part; })()
    })
  });
  const forwarded = [];
  const stream = provider.generateStream([{ role: 'user', content: 'goal' }], {
    onChunk: () => {}
  });
  for await (const piece of stream) forwarded.push(piece);
  assert.deepEqual(forwarded, ['## Ans', 'wer\nok [1]'], 'only content deltas, in order');
  assert.equal(stream.finalPayload.text, '## Answer\nok [1]');
  assert.equal(stream.finalPayload.model, ORBIT_MODEL_ID);
  assert.equal(calls[0].params.stream, true);
  assert.equal(calls[0].params.model, ORBIT_MODEL_ID);
});

test('adapter generateStream maps a mid-stream failure and never yields a finalPayload', async () => {
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      create: async () => (async function* () {
        yield { choices: [{ delta: { content: 'half a rep' } }] };
        throw Object.assign(new Error('The server had an error'), { status: 503 });
      })()
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'goal' }]);
  const received = [];
  await assert.rejects((async () => {
    for await (const piece of stream) received.push(piece);
  })(), (error) => error.code === 'GROQ_UNAVAILABLE');
  assert.deepEqual(received, ['half a rep'], 'text received before the failure is kept');
  assert.equal(stream.finalPayload, null, 'a failed stream has no final payload — it can never complete');
});

// Groq's default output budget for openai/gpt-oss-20b is 2048 completion
// tokens, and this model reasons before it writes — reproduced live
// 2026-12-18: production-shaped request, finish=length, reasoning_tokens=2046,
// content="", which killed two real tasks with "The model returned an empty
// response." These tests pin the fix: an explicit budget on BOTH call paths,
// and an honest, distinct error when reasoning still starves the report.
test('adapter sends an explicit output budget on both call paths so reasoning cannot starve the report', async () => {
  const calls = [];
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      calls,
      create: async (params) => params.stream
        ? (async function* () { yield { choices: [{ delta: { content: '## Answer\nok [1]' }, finish_reason: 'stop' }] }; })()
        : { choices: [{ message: { role: 'assistant', content: '## Answer\nok [1]' }, finish_reason: 'stop' }] }
    })
  });
  await provider.generate([{ role: 'user', content: 'goal' }]);
  const stream = provider.generateStream([{ role: 'user', content: 'goal' }]);
  for await (const _piece of stream) { /* drain */ }
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.params.max_completion_tokens, ORBIT_MAX_COMPLETION_TOKENS,
      'every Orbit request states its output budget explicitly');
  }
  assert.ok(ORBIT_MAX_COMPLETION_TOKENS > 2048,
    'the budget must exceed Groq’s 2048 default, or reasoning still eats everything');
});

test('an empty stream that ran out of output budget reports the reasoning starvation honestly', async () => {
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      create: async () => (async function* () {
        // The reproduced failure: reasoning deltas, then length — zero content.
        yield { choices: [{ delta: { role: 'assistant', content: '' } }] };
        yield { choices: [{ delta: { reasoning: 'thinking about citations…' } }] };
        yield { choices: [{ delta: {}, finish_reason: 'length' }] };
      })()
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'goal' }]);
  await assert.rejects((async () => {
    for await (const _piece of stream) { /* drain */ }
  })(), /output budget on internal reasoning/,
  'finish=length with no content must name the real cause, not a generic empty response');
  assert.equal(stream.finalPayload, null, 'a starved stream can never complete a report');
});

test('a genuinely empty completion without truncation keeps the classic empty-response error', async () => {
  const provider = createOrbitModel({
    env: { GROQ_API_KEY: 'unit-test-key' },
    client: fakeOpenAIClient({
      create: async () => ({ choices: [{ message: { role: 'assistant', content: '   ' }, finish_reason: 'stop' }] })
    })
  });
  await assert.rejects(
    provider.generate([{ role: 'user', content: 'goal' }]),
    /The model returned an empty response\./
  );
});

test('the report budget ceiling keeps the ORBIT_AI_TIMEOUT_MS meaning', () => {
  assert.equal(orbitTimeoutMs({}), 900_000, 'default absolute ceiling is unchanged');
  assert.equal(orbitTimeoutMs({ ORBIT_AI_TIMEOUT_MS: '1234' }), 1234, 'the existing override still applies');
});

// --- No silent fallback -----------------------------------------------------
// Source-level guard: nothing in Orbit's own source constructs the local
// runtime, reads its env vars, or names its model. If someone re-introduces
// a Qwen path, this fails instead of quietly running the wrong model.
test('no Orbit source builds an Ollama/Qwen provider or reads its settings', () => {
  const offenders = [];
  for (const name of readdirSync(here)) {
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
    const source = readFileSync(path.join(here, name), 'utf8');
    const hits = source.match(/createOllamaProvider|ollamaProvider|OLLAMA_[A-Z_]+|qwen[0-9]/gi) || [];
    if (hits.length) offenders.push(`${name}: ${[...new Set(hits)].join(', ')}`);
  }
  assert.deepEqual(offenders, [], `Orbit must not reference the local runtime:\n${offenders.join('\n')}`);
});

// Same idea for the previous provider: Orbit reaches Groq through
// server/groq.mjs only. A re-introduced Gemini client (or its env var)
// would silently split Orbit across two providers, so it fails here instead.
test('no Orbit source builds a Gemini provider or reads its settings', () => {
  const offenders = [];
  for (const name of readdirSync(here)) {
    if (!name.endsWith('.mjs') || name.endsWith('.test.mjs')) continue;
    const source = readFileSync(path.join(here, name), 'utf8');
    const hits = source.match(/createGeminiProvider|readGeminiConfig|GEMINI_API_KEY|server\/gemini/g) || [];
    if (hits.length) offenders.push(`${name}: ${[...new Set(hits)].join(', ')}`);
  }
  assert.deepEqual(offenders, [], `Orbit must reach its model through server/groq.mjs only:\n${offenders.join('\n')}`);
});

test('the worker wires generate + health through the pinned Groq model', () => {
  const source = readFileSync(path.join(here, 'worker.mjs'), 'utf8');
  const start = source.indexOf('createWorker({');
  assert.ok(start > -1, 'the worker builds its executeTask dependencies');
  const block = source.slice(start, start + 900);
  assert.match(block, /generate:\s*orbitStreamGenerate\(/, 'report writing goes through the Orbit model adapter');
  assert.match(block, /healthCheck:\s*orbitHealthCheck\(/, 'the health gate uses the same adapter');
  assert.doesNotMatch(block, /ollama/i, 'the worker never constructs the local runtime');
  assert.match(source, /createOrbitModel\(\)/, 'the worker builds Orbit\'s provider');
  assert.match(source, /ORBIT_MODEL_ID/, 'the startup log names the exact model');
});

test('the planner in server.mjs uses the Orbit Groq adapter, not the local provider', () => {
  const source = readFileSync(path.join(projectRoot, 'server.mjs'), 'utf8');
  const start = source.indexOf("app.use('/api/orbit'");
  assert.ok(start > -1, 'the Orbit router is mounted');
  const block = source.slice(Math.max(0, start - 300), start + 600);
  assert.match(block, /orbitGenerate\(/, 'the planner generates through the Orbit adapter');
  assert.match(block, /createOrbitModel\(\)/, 'the planner builds Orbit\'s provider');
  assert.doesNotMatch(block, /ollama|qwen/i, 'the planner never reaches the local provider');
});
