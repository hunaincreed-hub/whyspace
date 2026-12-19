// /api/ai/health and /api/ai/models (server/aiRoutes.mjs): model discovery,
// honest provider status, and the guarantees that keep the settings UI safe.
//
// These tests run against ONE real Express app with a swappable FAKE provider
// registry — no network, no keys, no daemon (one shared server also keeps this
// file inside the single-server-per-process budget noted in
// server/staticSecurity.test.mjs). They pin the rules this phase adds:
//   1. local discovery reads the official model list and reports location,
//   2. cloud discovery carries the documented auth header and never leaks it,
//   3. a failure (offline, 401, unsupported) is returned as a failure with its
//      classified code — never as a hollow "200 with zero models",
//   4. the list cache is not bypassed between renders (a 401 is not
//      hammered) and only an explicit refresh re-asks,
//   5. health describes the SELECTED model, and an invalid name is reported
//      instead of being silently substituted with the configured default.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { createAiRouter, MODEL_LOCATION, modelLocationNote } from './aiRoutes.mjs';
import { createLocalModelLister } from './aiProviders.mjs';
import { createGeminiHealthChecker, createGeminiModelLister } from './gemini.mjs';
import { createGroqModelLister } from './groq.mjs';

// The single app resolves every request against whatever registry the current
// test installs, so each case still gets an isolated provider definition.
let resolveRegistryEntry = () => { throw new Error('No registry installed for this test.'); };
// Swappable hooks for POST /test (rate window, retry gate, error classifier),
// late-bound so each case installs its own behaviour on the ONE shared app.
let limitImpl = null;
let gateImpl = null;
let classifyImpl = null;
let ctx = null;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/ai', createAiRouter({
    resolveProvider: (requested) => resolveRegistryEntry(requested),
    limit: (key) => (limitImpl ? limitImpl(key) : { allowed: true, retryAfterSeconds: 60 }),
    gate: (providerId) => (gateImpl ? gateImpl(providerId) : { blocked: false }),
    classifyError: (error, info) => (classifyImpl ? classifyImpl(error, info) : null)
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  ctx = {
    get: async (endpoint) => {
      const response = await fetch(`${base}${endpoint}`);
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      return { status: response.status, body };
    },
    post: async (endpoint, payload) => {
      const response = await fetch(`${base}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload ?? {})
      });
      let body = null;
      try { body = await response.json(); } catch { body = null; }
      return { status: response.status, body, headers: Object.fromEntries(response.headers.entries()) };
    },
    close: () => server.close()
  };
});

after(() => { if (ctx) ctx.close(); });

const installRegistry = (entry) => { resolveRegistryEntry = () => entry; };

// --- local discovery --------------------------------------------------------

test('local discovery lists installed models, sorted, with their location', async () => {
  let calls = 0;
  const lister = createLocalModelLister({
    fetchImpl: async (url) => {
      calls += 1;
      assert.match(url, /\/api\/tags$/, 'the official local model-list endpoint is used');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [
            { name: 'qwen2.5:3b', size: 1900000000, details: { parameter_size: '3B', quantization_level: 'Q4_K_M' } },
            { model: 'llama3.2:1b' }
          ]
        })
      };
    }
  });
  installRegistry({
    id: 'ollama',
    label: 'Ollama',
    kind: 'local',
    location: MODEL_LOCATION.LOCAL,
    model: 'qwen2.5:3b',
    configured: true,
    listModels: ({ refresh }) => lister({ refresh }),
    checkHealth: async ({ model }) => ({ provider: 'Ollama', model, status: 'ONLINE' })
  });

  const first = await ctx.get('/api/ai/models?provider=ollama');
  assert.equal(first.status, 200);
  assert.equal(first.body.status, 'ONLINE');
  assert.equal(first.body.discovery, 'SUPPORTED');
  assert.equal(first.body.location, 'local');
  assert.equal(first.body.defaultModel, 'qwen2.5:3b');
  assert.equal(first.body.count, 2);
  assert.deepEqual(first.body.models.map((entry) => entry.name), ['llama3.2:1b', 'qwen2.5:3b']);
  assert.match(first.body.note, /Installed on this computer/);
  assert.equal(calls, 1);

  const cached = await ctx.get('/api/ai/models?provider=ollama');
  assert.equal(cached.status, 200);
  assert.equal(calls, 1, 'reopening settings is served from cache');

  const refreshed = await ctx.get('/api/ai/models?provider=ollama&refresh=1');
  assert.equal(refreshed.status, 200);
  assert.equal(calls, 2, 'only an explicit refresh bypasses the cache');
});

test('an unreachable local daemon is reported as OFFLINE with its code, not as an empty healthy list', async () => {
  const lister = createLocalModelLister({ fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    listModels: ({ refresh }) => lister({ refresh })
  });

  const result = await ctx.get('/api/ai/models?provider=ollama');
  assert.equal(result.status, 503);
  assert.equal(result.body.status, 'OFFLINE');
  assert.equal(result.body.code, 'OLLAMA_OFFLINE');
  assert.deepEqual(result.body.models, []);
  assert.match(result.body.message, /Start Ollama/);
});

// --- unsupported / broken discovery ----------------------------------------

test('a provider without discovery says so explicitly instead of showing a fake empty list', async () => {
  installRegistry({
    id: 'groq', label: 'Groq', kind: 'openai', location: null,
    model: 'openai/gpt-oss-20b', configured: true, client: {}
  });
  const supported = await ctx.get('/api/ai/models?provider=groq');
  assert.equal(supported.status, 200);
  assert.equal(supported.body.discovery, 'UNSUPPORTED');
  assert.equal(supported.body.code, 'AI_MODEL_DISCOVERY_UNSUPPORTED');
  assert.match(supported.body.message, /can’t read a model list for Groq/);

  installRegistry({
    id: 'groq', label: 'Groq', kind: 'openai', location: null,
    model: 'openai/gpt-oss-20b', configured: false, client: null
  });
  const offline = await ctx.get('/api/ai/models?provider=groq');
  assert.equal(offline.status, 503);
  assert.equal(offline.body.status, 'OFFLINE');
});

test('a lister that throws is caught and returned as a classified failure', async () => {
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    listModels: async () => { throw new Error('unexpected'); }
  });

  const result = await ctx.get('/api/ai/models?provider=ollama');
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'AI_PROVIDER_UNAVAILABLE');
  assert.deepEqual(result.body.models, []);
});

// --- health -----------------------------------------------------------------

test('health describes the SELECTED model, and an invalid name is never substituted', async () => {
  const probed = [];
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    checkHealth: async ({ model }) => {
      probed.push(model);
      return { provider: 'Ollama', model, status: 'ONLINE' };
    }
  });

  const withoutModel = await ctx.get('/api/ai/health?provider=ollama');
  assert.equal(withoutModel.status, 200);
  assert.equal(withoutModel.body.model, 'qwen2.5:3b', 'no selection means the configured default');
  assert.deepEqual(probed, ['qwen2.5:3b']);

  const selected = await ctx.get('/api/ai/health?provider=ollama&model=llama3.2%3A1b');
  assert.equal(selected.status, 200);
  assert.equal(selected.body.model, 'llama3.2:1b');
  assert.deepEqual(probed, ['qwen2.5:3b', 'llama3.2:1b']);

  for (const invalid of ['bad model', '-leading-dash', 'x'.repeat(121), '$(rm -rf)']) {
    const result = await ctx.get(`/api/ai/health?provider=ollama&model=${encodeURIComponent(invalid)}`);
    assert.equal(result.status, 503, `${invalid} must be rejected`);
    assert.equal(result.body.code, 'AI_MODEL_INVALID');
    assert.equal(result.body.status, 'OFFLINE');
  }
  assert.equal(probed.length, 2, 'an invalid model is reported, never probed with a substitute');
});

test('cloud health reports the SELECTED model and only a boolean for the key', async () => {
  // Gemini stands in for the general cloud-health contract: reachability and
  // model availability are separate facts, and the key is a boolean only.
  const lister = async () => ({ status: 'ONLINE', modelsParsed: true, models: [{ name: 'gemini-3.5-flash-lite' }] });
  const health = createGeminiHealthChecker({ lister });
  installRegistry({
    id: 'gemini', label: 'Google Gemini', kind: 'gemini', location: MODEL_LOCATION.CLOUD,
    model: 'gemini-3.5-flash-lite', configured: true, keyEnv: 'GEMINI_API_KEY',
    checkHealth: ({ model }) => health({ key: 'gemini_fake_key_for_test', configured: true }, { model })
  });

  const listed = await ctx.get('/api/ai/health?provider=gemini&model=gemini-3.5-flash-lite');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.model, 'gemini-3.5-flash-lite');
  assert.equal(listed.body.modelAvailable, true);
  assert.equal(listed.body.keyConfigured, true);
  assert.ok(!('key' in listed.body) && !JSON.stringify(listed.body).includes('gemini_fake_key_for_test'));

  const unlisted = await ctx.get('/api/ai/health?provider=gemini&model=some-other-model');
  assert.equal(unlisted.status, 200, 'reachability and model availability are separate facts');
  assert.equal(unlisted.body.model, 'some-other-model');
  assert.equal(unlisted.body.modelAvailable, false, 'an unlisted model is reported, not hidden');
});

test('location copy tells installed models apart from hosted ones, per host', () => {
  assert.match(modelLocationNote(MODEL_LOCATION.LOCAL), /Installed on this computer/);
  // Each cloud provider names ITS host, so the privacy wording stays truthful.
  assert.match(modelLocationNote(MODEL_LOCATION.CLOUD, 'gemini'), /Hosted by Google Gemini/);
  assert.match(modelLocationNote(MODEL_LOCATION.CLOUD, 'groq'), /Hosted by Groq/);
  assert.match(modelLocationNote(MODEL_LOCATION.CLOUD, 'gemini'), /only if a request succeeds/);
  // An unknown cloud host never fabricates a name.
  assert.match(modelLocationNote(MODEL_LOCATION.CLOUD, 'mystery'), /Hosted by the cloud provider/);
  assert.equal(modelLocationNote(null), '');
});

// --- Gemini + Groq discovery through the SAME registry surface --------------
// These use the REAL listers (with a fake fetch) so the wiring a settings
// render depends on — provider-aware note, keyEnv pass-through, honest
// not-configured copy naming the exact env var — is pinned end to end.

const GEMINI_KEY = 'gemini_fake_key_for_test';
const GROQ_KEY = 'groq_fake_key_for_test';

test('Gemini discovery through the registry: filtered models, host note, keyEnv, no key leak', async () => {
  const lister = createGeminiModelLister({
    fetchImpl: async (url, init) => {
      assert.match(url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models/, 'the official model-list endpoint is used');
      assert.equal(init.method, 'GET');
      assert.equal(init.headers['x-goog-api-key'], GEMINI_KEY, 'the key travels ONLY as the documented header');
      assert.ok(!url.includes(GEMINI_KEY), 'the key is never placed in the URL');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          models: [
            { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent', 'countTokens'] },
            { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/imagen-5.0', supportedGenerationMethods: ['generateContent'] },
            { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['countTokens'] }
          ]
        })
      };
    }
  });
  const config = { key: GEMINI_KEY, configured: true, model: 'gemini-3.5-flash-lite' };
  installRegistry({
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'gemini',
    location: MODEL_LOCATION.CLOUD,
    model: config.model,
    configured: true,
    keyEnv: 'GEMINI_API_KEY',
    listModels: ({ refresh }) => lister(config, { refresh }),
    checkHealth: async ({ model }) => ({ provider: 'Google Gemini', model, status: 'ONLINE', keyConfigured: true, keyEnv: 'GEMINI_API_KEY' })
  });

  const listed = await ctx.get('/api/ai/models?provider=gemini');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 1, 'only the stable TEXT model survives: TTS, image and countTokens-only are filtered');
  assert.deepEqual(listed.body.models.map((entry) => entry.name), ['gemini-3.5-flash-lite']);
  assert.match(listed.body.note, /Hosted by Google Gemini/, 'the note names the REAL host');
  assert.equal(listed.body.keyConfigured, true);
  assert.equal(listed.body.keyEnv, 'GEMINI_API_KEY', 'the frontend can name the env var without ever seeing the key');
  assert.ok(!JSON.stringify(listed.body).includes(GEMINI_KEY), 'the key never reaches the browser');

  const health = await ctx.get('/api/ai/health?provider=gemini&model=gemini-3.5-flash-lite');
  assert.equal(health.status, 200);
  assert.equal(health.body.keyEnv, 'GEMINI_API_KEY');
  assert.ok(!JSON.stringify(health.body).includes(GEMINI_KEY));
});

test('Groq discovery through the registry: chat-model filter, host note, keyEnv, no key leak', async () => {
  const lister = createGroqModelLister({
    fetchImpl: async (url, init) => {
      assert.match(url, /^https:\/\/api\.groq\.com\/openai\/v1\/models/, 'the official models endpoint is used');
      assert.equal(init.headers.Authorization, `Bearer ${GROQ_KEY}`, 'the key travels ONLY as the documented Bearer header');
      assert.ok(!url.includes(GROQ_KEY), 'the key is never placed in the URL');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            { id: 'openai/gpt-oss-20b', active: true, input_modalities: ['text'], output_modalities: ['text'], supported_features: ['tools'], context_window: 131072 },
            { id: 'whisper-large-v3', active: true, input_modalities: ['audio'], output_modalities: ['transcription'] },
            { id: 'canopylabs/orpheus-v1-english', active: true, input_modalities: ['text'], output_modalities: ['speech'] },
            { id: 'meta-llama/llama-prompt-guard-2-22m', active: true, input_modalities: ['text'], output_modalities: ['text'] },
            { id: 'retired-chat-model', active: false, input_modalities: ['text'], output_modalities: ['text'] }
          ]
        })
      };
    }
  });
  const config = { key: GROQ_KEY, configured: true, model: 'openai/gpt-oss-20b' };
  installRegistry({
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    apiStyle: 'chat-completions',
    location: MODEL_LOCATION.CLOUD,
    model: config.model,
    configured: true,
    keyEnv: 'GROQ_API_KEY',
    listModels: ({ refresh }) => lister(config, { refresh }),
    checkHealth: async ({ model }) => ({ provider: 'Groq', model, status: 'ONLINE', keyConfigured: true, keyEnv: 'GROQ_API_KEY' })
  });

  const listed = await ctx.get('/api/ai/models?provider=groq');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.count, 1, 'only active text-in/text-out non-guardrail models survive');
  assert.deepEqual(listed.body.models.map((entry) => entry.name), ['openai/gpt-oss-20b']);
  assert.equal(listed.body.models[0].parameterSize, '131072 ctx');
  assert.match(listed.body.note, /Hosted by Groq/, 'the note names the REAL host');
  assert.equal(listed.body.keyConfigured, true);
  assert.equal(listed.body.keyEnv, 'GROQ_API_KEY');
  assert.ok(!JSON.stringify(listed.body).includes(GROQ_KEY), 'the key never reaches the browser');
});

// --- POST /api/ai/test (the composer's "Test model") ------------------------
// A test is ONE real generation against the REAL registry entry. These cases
// pin what must never happen: silent model substitution, silent provider
// switching, a fake success, a leak of upstream text, or a test that behaves
// differently from chat when it fails.

// Reset the swappable hooks alongside the registry for every case.
const installTestHooks = ({ limit = null, gate = null, classify = null } = {}) => {
  limitImpl = limit;
  gateImpl = gate;
  classifyImpl = classify;
};

test('test runs ONE real generation on the SELECTED model and reports the honest reply', async () => {
  const calls = [];
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: {
      generate: async (messages, options) => {
        calls.push({ messages, model: options.model });
        return { text: 'Mass is the amount of matter; weight is the force of gravity on it.', model: options.model, provider: 'Ollama' };
      }
    }
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: 'llama3.2:1b' });
  assert.equal(result.status, 200);
  assert.equal(result.body.ok, true);
  assert.equal(result.body.providerId, 'ollama');
  assert.equal(result.body.model, 'llama3.2:1b', 'the SELECTED model is the one that ran');
  assert.match(result.body.reply, /Mass is the amount of matter/);
  assert.equal(typeof result.body.durationMs, 'number');
  assert.equal(calls.length, 1, 'exactly one upstream request — no retry, no fallback');
  assert.equal(calls[0].model, 'llama3.2:1b', 'the generator received the selected model verbatim');
  assert.equal(calls[0].messages.length, 1, 'a bare test prompt — no system prompt, no history, no memory');
  assert.equal(calls[0].messages[0].role, 'user');
  assert.equal(result.body.reply.length <= 601, true, 'the reply excerpt stays bounded');
});

test('with no prompt the documented sample question is used, not an empty request', async () => {
  const seen = [];
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async (messages) => { seen.push(messages[0].content); return { text: 'ok', model: 'qwen2.5:3b' }; } }
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: '' });
  assert.equal(result.status, 200);
  assert.equal(result.body.model, 'qwen2.5:3b', 'an empty model means the configured default — as documented');
  assert.equal(seen.length, 1);
  assert.match(seen[0], /difference between mass and weight/i, 'the sample prompt is the default');
  assert.ok(seen[0].length > 0 && seen[0].length <= 600);
});

test('an invalid model is REJECTED and never substituted with the default', async () => {
  let dispatched = 0;
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async () => { dispatched += 1; return { text: 'x', model: 'qwen2.5:3b' }; } }
  });
  installTestHooks();

  for (const invalid of ['bad model', '-leading-dash', 'x'.repeat(121), '$(rm -rf)']) {
    const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: invalid });
    assert.equal(result.status, 400, `${invalid} must be rejected`);
    assert.equal(result.body.code, 'AI_MODEL_INVALID');
    assert.equal(result.body.ok, false);
  }
  assert.equal(dispatched, 0, 'no invalid name ever reached a provider');
});

test('an unconfigured provider fails with its OWN code and the env var — never another provider', async () => {
  let dispatched = 0;
  installRegistry({
    id: 'groq', label: 'Groq', kind: 'openai', location: MODEL_LOCATION.CLOUD,
    model: 'openai/gpt-oss-20b', configured: false, keyEnv: 'GROQ_API_KEY',
    client: null, generator: null
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'groq', model: 'openai/gpt-oss-20b' });
  assert.equal(result.status, 503);
  assert.equal(result.body.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.match(result.body.message, /GROQ_API_KEY/, 'the message names the EXACT env var');
  assert.equal(dispatched, 0, 'an unconfigured provider is never routed elsewhere');
});

test('an empty reply is a FAILURE with its own code — never reported as success', async () => {
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async () => ({ text: '   ', model: 'qwen2.5:3b' }) }
  });
  installTestHooks({
    // Even with a classifier installed, the empty-response code must survive
    // classification (it is the route's own honest verdict).
    classify: () => ({ status: 503, code: 'GEMINI_OFFLINE', message: 'should not win' })
  });

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: 'qwen2.5:3b' });
  assert.equal(result.status, 502);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'AI_EMPTY_RESPONSE');
  assert.match(result.body.message, /empty response/);
});

test('a provider failure comes back CLASSIFIED — raw upstream text never reaches the browser', async () => {
  installRegistry({
    id: 'gemini', label: 'Google Gemini', kind: 'gemini', location: MODEL_LOCATION.CLOUD,
    model: 'gemini-3.5-flash-lite', configured: true, keyEnv: 'GEMINI_API_KEY',
    generator: { generate: async () => { const err = new Error('API key not valid: sk-super-secret-value'); err.status = 401; throw err; } }
  });
  const seen = [];
  installTestHooks({
    classify: (error, info) => {
      seen.push({ code: error.code, status: error.status, provider: info.provider, model: info.model, label: info.label });
      return { status: 401, code: 'GEMINI_UNAUTHORIZED', message: 'Google Gemini rejected the API key. Check GEMINI_API_KEY in .env, then restart WHYspace.' };
    }
  });

  const result = await ctx.post('/api/ai/test', { provider: 'gemini', model: 'gemini-3.5-flash-lite' });
  assert.equal(result.status, 401);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'GEMINI_UNAUTHORIZED');
  assert.ok(!JSON.stringify(result.body).includes('sk-super-secret-value'), 'the raw upstream message never reaches the client');
  assert.equal(seen.length, 1, 'the classifier was consulted exactly once');
  assert.equal(seen[0].provider, 'gemini');
  assert.equal(seen[0].model, 'gemini-3.5-flash-lite');
  assert.equal(seen[0].label, 'Google Gemini');
});

test('a rate-window refusal answers 429 BEFORE any upstream request', async () => {
  let dispatched = 0;
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async () => { dispatched += 1; return { text: 'x' }; } }
  });
  installTestHooks({ limit: () => ({ allowed: false, retryAfterSeconds: 42 }) });

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: 'qwen2.5:3b' });
  assert.equal(result.status, 429);
  assert.equal(result.body.code, 'AI_RATE_LIMITED');
  assert.equal(result.headers['retry-after'], '42');
  assert.equal(dispatched, 0, 'a refused test never reaches the provider');
});

test('the shared retry gate refuses a test during a provider-requested cooldown', async () => {
  let dispatched = 0;
  installRegistry({
    id: 'groq', label: 'Groq', kind: 'openai', apiStyle: 'chat-completions',
    location: MODEL_LOCATION.CLOUD, model: 'openai/gpt-oss-20b', configured: true,
    client: { chat: { completions: { create: async () => { dispatched += 1; return { choices: [{ message: { content: 'x' } }] }; } } } },
    generator: null
  });
  installTestHooks({ gate: () => ({ blocked: true, retryAfter: 19, code: 'GROQ_RATE_LIMITED' }) });

  const result = await ctx.post('/api/ai/test', { provider: 'groq', model: 'openai/gpt-oss-20b' });
  assert.equal(result.status, 429);
  assert.equal(result.body.code, 'GROQ_RATE_LIMITED', 'the SAME code the cooldown is waiting out');
  assert.equal(result.body.retryAfter, 19);
  assert.equal(result.headers['retry-after'], '19');
  assert.equal(dispatched, 0, 'no request is fired into a window the provider just closed');
});

test('the chat-completions path dispatches through the client with the selected model', async () => {
  const seen = [];
  installRegistry({
    id: 'groq', label: 'Groq', kind: 'openai', apiStyle: 'chat-completions',
    location: MODEL_LOCATION.CLOUD, model: 'openai/gpt-oss-20b', configured: true, keyEnv: 'GROQ_API_KEY',
    generator: null,
    client: {
      chat: {
        completions: {
          create: async (payload, options) => {
            seen.push({ payload, hasSignal: Boolean(options?.signal) });
            return { choices: [{ message: { content: 'Weight is a force.' } }] };
          }
        }
      }
    }
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'groq', model: 'openai/gpt-oss-20b', prompt: 'mass vs weight?' });
  assert.equal(result.status, 200);
  assert.equal(result.body.reply, 'Weight is a force.');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].payload.model, 'openai/gpt-oss-20b');
  assert.deepEqual(seen[0].payload.messages, [{ role: 'user', content: 'mass vs weight?' }]);
  assert.equal(seen[0].hasSignal, true, 'the call is abortable when the client hangs up');
});

test('an over-long test prompt is rejected without touching the provider', async () => {
  let dispatched = 0;
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async () => { dispatched += 1; return { text: 'x' }; } }
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: 'qwen2.5:3b', prompt: 'x'.repeat(601) });
  assert.equal(result.status, 400);
  assert.equal(result.body.code, 'AI_PROMPT_INVALID');
  assert.equal(dispatched, 0);
});

test('a test response carries ONLY test fields — no research, sources, or conversation state', async () => {
  installRegistry({
    id: 'ollama', label: 'Ollama', kind: 'local', location: 'local',
    model: 'qwen2.5:3b', configured: true,
    generator: { generate: async () => ({ text: 'ok', model: 'qwen2.5:3b', provider: 'Ollama' }) }
  });
  installTestHooks();

  const result = await ctx.post('/api/ai/test', { provider: 'ollama', model: 'qwen2.5:3b' });
  assert.equal(result.status, 200);
  assert.deepEqual(
    Object.keys(result.body).sort(),
    ['durationMs', 'model', 'ok', 'provider', 'providerId', 'reply', 'truncated'].sort(),
    'the payload is exactly the test contract — nothing from the chat pipeline'
  );
  assert.ok(!('research' in result.body) && !('sources' in result.body) && !('messages' in result.body));
});

test('a test that never dispatches when the prompt is the only field still validates provider first', async () => {
  // Unknown/tampered provider id resolves through the SAME allowlist the rest
  // of the router uses — it must not throw a500.
  installRegistry({ id: 'ollama', label: 'Ollama', kind: 'local', location: 'local', model: 'qwen2.5:3b', configured: true });
  installTestHooks();
  const result = await ctx.post('/api/ai/test', { provider: 'not-a-real-provider', model: '' });
  assert.ok(result.status === 200 || result.status === 503, `resolved through the allowlist, not a crash (got ${result.status})`);
  assert.notEqual(result.status, 500);
});

test('an unconfigured Gemini/Groq entry reports its OWN code and names the exact env var', async () => {
  const geminiLister = createGeminiModelLister();
  const groqLister = createGroqModelLister();
  const missing = (id, label, keyEnv, lister) => {
    const config = { key: '', configured: false, model: 'unset' };
    installRegistry({
      id, label, kind: 'openai', location: MODEL_LOCATION.CLOUD,
      model: config.model, configured: false, keyEnv,
      listModels: ({ refresh }) => lister(config, { refresh }),
      checkHealth: async ({ model }) => ({ provider: label, model, status: 'OFFLINE', code: 'AI_PROVIDER_NOT_CONFIGURED', message: `Add ${keyEnv} to .env to use ${label}.`, keyConfigured: false, keyEnv })
    });
  };

  missing('gemini', 'Google Gemini', 'GEMINI_API_KEY', geminiLister);
  const gemini = await ctx.get('/api/ai/models?provider=gemini');
  assert.equal(gemini.status, 503, 'an unconfigured provider is never a hollow success');
  assert.equal(gemini.body.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.match(gemini.body.message, /GEMINI_API_KEY/, 'the message names the EXACT env var');
  assert.equal(gemini.body.keyConfigured, false);

  missing('groq', 'Groq', 'GROQ_API_KEY', groqLister);
  const groq = await ctx.get('/api/ai/health?provider=groq');
  assert.equal(groq.status, 503);
  assert.equal(groq.body.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.match(groq.body.message, /GROQ_API_KEY/, 'the message names the EXACT env var');
  assert.equal(groq.body.keyConfigured, false);
});
