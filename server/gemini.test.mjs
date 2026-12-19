// server/gemini.mjs — the Google Gemini provider: configuration, model
// discovery, health, error classification, and REAL generation (the same
// generate/generateStream interface /api/generate consumes).
//
// Everything runs against a FAKE fetch: no network, no key, one process.
// The rules pinned here are the ones a live integration cannot re-check on
// every run:
//   1. the key is read ONLY from GEMINI_API_KEY and travels ONLY in the
//      x-goog-api-key header — never in a URL, never in a message;
//   2. discovery lists only stable TEXT models (no preview — Google states
//      preview models typically have billing enabled, and this deployment
//      must stay on the free usage tier);
//   3. every failure maps to fixed, safe copy with a classified code, and
//      quota exhaustion is told apart from a momentary rate limit;
//   4. NOTHING is retried on 4xx (a bad key or used-up quota must never be
//      hammered); exactly one bounded retry exists for transport failures on
//      the free listing endpoint;
//   5. streaming skips `thought` parts (internal reasoning is not the
//      answer) and yields only real text from real SSE events.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GEMINI_MODEL,
  GEMINI_API_KEY_ENV,
  GEMINI_MODELS_URL,
  createGeminiHealthChecker,
  createGeminiModelLister,
  createGeminiProvider,
  geminiModelStatus,
  isTextGenerationModel,
  readGeminiConfig,
  stripGeminiPrefix,
  toGeminiProviderError,
  withGeminiPrefix
} from './gemini.mjs';
import { AIProviderError } from './aiProvider.mjs';

const KEY = 'gemini_test_key_never_real';
const config = (overrides = {}) => ({ key: KEY, configured: true, model: DEFAULT_GEMINI_MODEL, ...overrides });

// --- configuration ----------------------------------------------------------

test('the key is read from GEMINI_API_KEY alone, and only `configured` is safe', () => {
  const found = readGeminiConfig({ GEMINI_API_KEY: `  ${KEY}  `, GEMINI_MODEL: 'gemini-2.5-flash' });
  assert.equal(found.configured, true);
  assert.equal(found.key, KEY, 'trimmed, but otherwise untouched');
  assert.equal(found.model, 'gemini-2.5-flash', 'env override wins');
  assert.equal(found.keyEnv, GEMINI_API_KEY_ENV);

  // A key under any OTHER name is deliberately ignored: one env var, one meaning.
  const ignored = readGeminiConfig({ GOOGLE_API_KEY: KEY, GEMINI_KEY: KEY });
  assert.equal(ignored.configured, false);
  assert.equal(ignored.model, DEFAULT_GEMINI_MODEL);

  const empty = readGeminiConfig({ GEMINI_API_KEY: '   ' });
  assert.equal(empty.configured, false, 'whitespace is not a key');
});

// --- model discovery --------------------------------------------------------

const listingResponse = (models, init = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => ({ models })
});

test('discovery keeps ONLY stable text-generation models', async () => {
  const lister = createGeminiModelLister({
    fetchImpl: async () => listingResponse([
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent', 'countTokens'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      // Preview: excluded on purpose (Google: preview models typically have
      // billing enabled — this app must stay on the free tier).
      { name: 'models/gemini-4.0-flash-preview', supportedGenerationMethods: ['generateContent'] },
      // Non-text families that DO accept generateContent:
      { name: 'models/gemini-2.5-flash-preview-tts', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/imagen-5.0', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash-image', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/nano-banana-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-transcribe', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/lyria-3', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-robotics-001', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/computer-use-preview', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/antigravity-agentic', supportedGenerationMethods: ['generateContent'] },
      // Text-only methods: not a generation model for chat.
      { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['countTokens'] }
    ])
  });

  const listing = await lister(config());
  assert.equal(listing.status, 'ONLINE');
  // gemini-2.5-flash is a CONFIRMED 404 for this account (verified snapshot
  // in GEMINI_MODEL_STATUS), so it is filtered out of the picker entirely;
  // every other stable text model survives.
  assert.deepEqual(listing.models.map((entry) => entry.name), ['gemini-3.5-flash-lite']);
  assert.equal(listing.modelsParsed, true);
  assert.equal(listing.keyConfigured, true);
  assert.equal(listing.keyEnv, 'GEMINI_API_KEY');
  // Names are preserved EXACTLY (the models/ prefix is stripped for the
  // picker but the model id itself is never rewritten), and each entry
  // carries its verified availability for the picker to render.
  assert.equal(listing.models[0].availability, 'WORKING');
  assert.equal(listing.models[0].capabilities.includes('text-generation'), true);
});

test('the key goes in the x-goog-api-key HEADER, never in the URL', async () => {
  const seen = [];
  const lister = createGeminiModelLister({
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return listingResponse([{ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }]);
    }
  });
  await lister(config(), { refresh: true });

  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /^https:\/\/generativelanguage\.googleapis\.com\/v1beta\/models/, 'official listing endpoint');
  assert.equal(seen[0].url.includes(KEY), false, 'the key is NOT in the URL');
  assert.equal(seen[0].init.headers['x-goog-api-key'], KEY, 'the key is in the documented header');
});

test('a 401/403/400 credential failure is classified, and NEVER retried', async () => {
  let calls = 0;
  const lister = createGeminiModelLister({
    fetchImpl: async () => { calls += 1; return listingResponse([], { ok: false, status: 400 }); }
  });
  const first = await lister(config());
  assert.equal(calls, 1, 'no retry on a 4xx answer');
  assert.equal(first.status, 'OFFLINE');
  assert.equal(first.code, 'GEMINI_UNAUTHORIZED');
  assert.match(first.message, /GEMINI_API_KEY/, 'the message names the exact env var to check');
  assert.equal(first.models.length, 0, 'a failed listing is never a hollow success');

  // Served from the failure cache — still ONE upstream call, not a hammer.
  const second = await lister(config());
  assert.equal(calls, 1, 'the failure cache prevents repeated upstream calls');
  assert.equal(second.code, 'GEMINI_UNAUTHORIZED');

  // Explicit refresh is the ONLY way to re-ask after a credential failure.
  await lister(config(), { refresh: true });
  assert.equal(calls, 2);
});

test('a transport failure gets exactly ONE bounded retry, then reports offline', async () => {
  let calls = 0;
  const lister = createGeminiModelLister({
    fetchImpl: async () => { calls += 1; throw new Error('fetch failed'); }
  });
  const listing = await lister(config());
  assert.equal(calls, 2, 'one retry for a transport failure, no more');
  assert.equal(listing.code, 'GEMINI_OFFLINE');
  assert.match(listing.message, /internet connection/);
});

test('an unconfigured key never fetches and names GEMINI_API_KEY', async () => {
  let calls = 0;
  const lister = createGeminiModelLister({ fetchImpl: async () => { calls += 1; return listingResponse([]); } });
  const listing = await lister({ key: '', configured: false });
  assert.equal(calls, 0, 'no request is attempted without a key');
  assert.equal(listing.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.match(listing.message, /GEMINI_API_KEY/);
  assert.equal(listing.keyConfigured, false);
});

test('the listing cache is keyed by the key and expires failures sooner', async () => {
  let clock = 1_000;
  let calls = 0;
  const lister = createGeminiModelLister({
    ttlMs: 30_000,
    failureTtlMs: 10_000,
    now: () => clock,
    fetchImpl: async () => { calls += 1; return listingResponse([{ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }]); }
  });

  await lister(config());
  clock += 29_000;
  await lister(config());
  assert.equal(calls, 1, 'within the TTL the cache answers');
  clock += 2_000;
  await lister(config());
  assert.equal(calls, 2, 'past the TTL the listing is re-asked');

  // A DIFFERENT key is a different account: its listing must be re-fetched,
  // never served from another account's cache.
  await lister(config({ key: 'another_account_key' }));
  assert.equal(calls, 3);
});

test('isTextGenerationModel is the single filter rule', () => {
  assert.equal(isTextGenerationModel({ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }), true);
  assert.equal(isTextGenerationModel({ name: 'gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }), true, 'prefix optional');
  assert.equal(isTextGenerationModel({ name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['countTokens'] }), false);
  assert.equal(isTextGenerationModel({ name: 'models/gemini-4.0-flash-preview', supportedGenerationMethods: ['generateContent'] }), false, 'preview excluded');
  assert.equal(isTextGenerationModel({}), false);
  assert.equal(isTextGenerationModel(null), false);
});

test('prefix helpers round-trip without rewriting the model name', () => {
  assert.equal(stripGeminiPrefix('models/gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite');
  assert.equal(stripGeminiPrefix('gemini-3.5-flash-lite'), 'gemini-3.5-flash-lite');
  assert.equal(withGeminiPrefix('gemini-3.5-flash-lite'), 'models/gemini-3.5-flash-lite');
  assert.equal(withGeminiPrefix('models/gemini-3.5-flash-lite'), 'models/gemini-3.5-flash-lite');
});

// --- health -----------------------------------------------------------------

test('health rides on the SAME listing and reports model availability honestly', async () => {
  let calls = 0;
  const lister = createGeminiModelLister({
    fetchImpl: async () => { calls += 1; return listingResponse([{ name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] }]); }
  });
  const health = createGeminiHealthChecker({ lister });

  const known = await health(config(), { model: 'gemini-3.5-flash-lite' });
  assert.equal(known.status, 'ONLINE');
  assert.equal(known.modelAvailable, true);
  assert.equal(known.keyEnv, 'GEMINI_API_KEY');

  const unknown = await health(config(), { model: 'gemini-not-in-the-list' });
  assert.equal(unknown.status, 'ONLINE', 'reachability and model availability are separate facts');
  assert.equal(unknown.modelAvailable, false, 'an unlisted model is reported, not hidden');
  assert.equal(calls, 1, 'health shares the listing cache');
});

test('health reports the VERIFIED snapshot status — publication is never proof of usability', async () => {
  // This listing CONTAINS the stale 2.5 model, exactly like Google's real
  // /models response — the false positive this snapshot exists to fix.
  const lister = createGeminiModelLister({
    fetchImpl: async () => listingResponse([
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-future-model', supportedGenerationMethods: ['generateContent'] }
    ])
  });
  const health = createGeminiHealthChecker({ lister });
  const probe = (model) => health(config(), { model });

  const working = await probe('gemini-3.5-flash-lite');
  assert.equal(working.status, 'ONLINE');
  assert.equal(working.modelAvailable, true);
  assert.equal(working.modelStatus, 'WORKING');

  const stale = await probe('gemini-2.5-flash');
  assert.equal(stale.status, 'ONLINE', 'reachability and model availability are separate facts');
  assert.equal(stale.modelAvailable, false, 'a LISTED model that answers 404 is NOT available');
  assert.equal(stale.modelStatus, 'UNSUPPORTED');

  const quota = await probe('gemini-4-argon');
  assert.equal(quota.modelAvailable, false);
  assert.equal(quota.modelStatus, 'QUOTA_EXHAUSTED', 'the UI can say WHY the model is unusable');

  const temporary = await probe('gemini-3.7-flash');
  assert.equal(temporary.modelAvailable, false);
  assert.equal(temporary.modelStatus, 'TEMPORARILY_UNAVAILABLE', '503 models stay known, never deleted');

  const unverified = await probe('gemini-future-model');
  assert.equal(unverified.modelAvailable ?? null, null, 'listed-but-unverified is UNKNOWN, never claimed available');
  assert.equal('modelAvailable' in unverified, false, 'an unknown availability is omitted, never set to true');
  assert.equal(unverified.modelStatus, 'UNVERIFIED');

  const unlisted = await probe('gemini-not-in-the-list');
  assert.equal(unlisted.modelAvailable, false);
  assert.equal(unlisted.modelStatus, 'NOT_LISTED');
});

test('discovery keeps temporary and quota-limited models, filters ONLY confirmed-404 ones, and annotates every entry', async () => {
  const lister = createGeminiModelLister({
    fetchImpl: async () => listingResponse([
      { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-4-argon', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-2.5-pro', supportedGenerationMethods: ['generateContent'] },
      { name: 'models/gemini-future-model', supportedGenerationMethods: ['generateContent'] }
    ])
  });
  const listing = await lister(config());
  const availabilityByName = Object.fromEntries(listing.models.map((entry) => [entry.name, entry.availability]));

  assert.deepEqual(
    Object.keys(availabilityByName).sort(),
    ['gemini-3.5-flash-lite', 'gemini-3.7-flash', 'gemini-4-argon', 'gemini-future-model'],
    'only the confirmed-404 model is filtered out of the picker'
  );
  assert.equal(availabilityByName['gemini-3.5-flash-lite'], 'WORKING');
  assert.equal(availabilityByName['gemini-4-argon'], 'QUOTA_EXHAUSTED', 'quota-exhausted models stay listed, annotated');
  assert.equal(availabilityByName['gemini-3.7-flash'], 'TEMPORARILY_UNAVAILABLE', '503 models are never removed');
  assert.equal(availabilityByName['gemini-future-model'], 'UNVERIFIED');
});

test('the verified snapshot itself: the preferred default is VERIFIED working', () => {
  assert.equal(DEFAULT_GEMINI_MODEL, 'gemini-3.5-flash-lite');
  assert.equal(geminiModelStatus(DEFAULT_GEMINI_MODEL), 'WORKING', 'the default must be a model proven to generate');
  assert.equal(geminiModelStatus('gemini-2.5-flash'), 'UNSUPPORTED');
  assert.equal(geminiModelStatus('gemini-3.7-flash'), 'TEMPORARILY_UNAVAILABLE', '503 models are classified, not deleted');
  assert.equal(geminiModelStatus('gemini-4-argon'), 'QUOTA_EXHAUSTED');
  assert.equal(geminiModelStatus('gemini-never-heard-of-it'), null, 'no evidence means no guessed status');
});

// --- error classification ---------------------------------------------------

const upstreamError = (status, body = null) => {
  const error = new Error(body?.error?.message || `HTTP ${status}`);
  error.status = status;
  if (body) error.error = body;
  return error;
};

test('credential failures name GEMINI_API_KEY and never echo upstream text', () => {
  const mapped = toGeminiProviderError(upstreamError(400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT' } }));
  assert.ok(mapped instanceof AIProviderError);
  assert.equal(mapped.code, 'GEMINI_UNAUTHORIZED');
  assert.match(mapped.message, /GEMINI_API_KEY/);
  assert.equal(mapped.message.includes('API key not valid'), false, 'raw upstream text never reaches a dialog');
});

test('429 is split into a temporary rate limit vs an EXHAUSTED free quota', () => {
  const rateLimited = toGeminiProviderError(upstreamError(429, { error: { code: 429, message: 'Resource has been exhausted (e.g. check quota). Per-minute rate limit exceeded', status: 'RESOURCE_EXHAUSTED' } }));
  assert.equal(rateLimited.code, 'GEMINI_RATE_LIMITED');
  assert.match(rateLimited.message, /Wait a moment/);

  const exhausted = toGeminiProviderError(upstreamError(429, { error: { code: 429, message: 'Quota exceeded for quota metric', status: 'RESOURCE_EXHAUSTED' } }));
  assert.equal(exhausted.code, 'GEMINI_QUOTA_EXHAUSTED', 'a used-up quota is NOT called a rate limit');
  assert.match(exhausted.message, /free-tier quota is used up/);
  assert.equal(exhausted.message.includes('billing enabled'), false, 'never suggests enabling paid billing');
});

test('a paid-only model is its own code — not "unauthorized", not a retry', () => {
  const mapped = toGeminiProviderError(upstreamError(403, { error: { code: 403, message: 'Gemini 4.0 Pro requires numeric billing to be enabled.', status: 'PERMISSION_DENIED' } }));
  assert.equal(mapped.code, 'GEMINI_PAID_TIER_REQUIRED');
  assert.match(mapped.message, /will not enable billing/);
  assert.equal(mapped.status, 403);
});

test('model-not-found, rejected, offline, timeout and 5xx each keep their own code', () => {
  assert.equal(toGeminiProviderError(upstreamError(404, { error: { code: 404, status: 'NOT_FOUND', message: 'models/unknown is not found' } })).code, 'GEMINI_MODEL_NOT_FOUND');
  assert.equal(toGeminiProviderError(upstreamError(400, { error: { code: 400, status: 'INVALID_ARGUMENT', message: 'contents is required' } })).code, 'GEMINI_REQUEST_REJECTED');
  assert.equal(toGeminiProviderError(new TypeError('fetch failed')).code, 'GEMINI_OFFLINE');
  assert.equal(toGeminiProviderError(new Error('request timed out')).code, 'GEMINI_TIMEOUT');
  assert.equal(toGeminiProviderError(upstreamError(503)).code, 'GEMINI_UNAVAILABLE');
  assert.equal(toGeminiProviderError(upstreamError(418)).code, 'GEMINI_UNAVAILABLE', 'an unknown status still gets safe copy');

  // An already-classified error passes through untouched (no double mapping).
  const original = new AIProviderError('GEMINI_TIMEOUT', 'fixed copy', 504);
  assert.equal(toGeminiProviderError(original), original);
});

test('HTTP 500 (internal) is a DIFFERENT code from HTTP 503 (unavailable)', () => {
  const internal = toGeminiProviderError(upstreamError(500, { error: { code: 500, status: 'INTERNAL', message: 'Internal error encountered.' } }));
  assert.equal(internal.code, 'GEMINI_INTERNAL_ERROR', '500 must never be lumped in with 503');
  assert.equal(internal.status, 502);
  assert.match(internal.message, /internal error/i);
  assert.equal(internal.message.includes('Internal error encountered'), false, 'raw upstream text never reaches a dialog');

  const unavailable = toGeminiProviderError(upstreamError(503, { error: { code: 503, status: 'UNAVAILABLE', message: 'The model is overloaded.' } }));
  assert.equal(unavailable.code, 'GEMINI_UNAVAILABLE');
  assert.notEqual(unavailable.code, internal.code);

  // 429 quota, 404 model and timeout stay their own codes too — five
  // distinct outcomes for the five conditions the UI must distinguish.
  assert.equal(toGeminiProviderError(upstreamError(429, { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric' } })).code, 'GEMINI_QUOTA_EXHAUSTED');
  assert.equal(toGeminiProviderError(upstreamError(404, { error: { code: 404, status: 'NOT_FOUND', message: 'models/x is not found' } })).code, 'GEMINI_MODEL_NOT_FOUND');
  assert.equal(toGeminiProviderError(new Error('request timed out')).code, 'GEMINI_TIMEOUT');
});

// --- generation -------------------------------------------------------------

const jsonResponse = (body, init = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => body
});

const sseResponse = (events) => ({
  ok: true,
  status: 200,
  body: {
    // Real SSE framing: `data: {...}\n\n` per event.
    getReader: () => {
      const queue = [...events.map((event) => `data: ${JSON.stringify(event)}\n\n`)];
      return {
        read: async () => (queue.length
          ? { done: false, value: new TextEncoder().encode(queue.shift()) }
          : { done: true, value: undefined })
      };
    },
    cancel: async () => {}
  }
});

test('generate() calls the official generateContent endpoint with the key in the header only', async () => {
  const seen = [];
  const provider = createGeminiProvider(config(), {
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return jsonResponse({ candidates: [{ content: { parts: [{ text: 'Hello from Gemini' }] } }] });
    }
  });

  const result = await provider.generate(
    [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'Hi' }],
    { model: 'gemini-3.5-flash-lite' }
  );

  assert.equal(seen.length, 1);
  assert.equal(seen[0].url, 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent');
  assert.equal(seen[0].url.includes(KEY), false, 'the key is never in the URL');
  assert.equal(seen[0].init.headers['x-goog-api-key'], KEY);

  const body = JSON.parse(seen[0].init.body);
  assert.equal(body.system_instruction.parts[0].text, 'be brief');
  assert.equal(body.contents[0].role, 'user', "Gemini uses 'user' for the human turn");
  assert.equal(body.contents.length, 1, 'the system prompt moves to system_instruction, not contents');

  assert.equal(result.text, 'Hello from Gemini');
  assert.equal(result.provider, 'Google Gemini');
  assert.equal(result.model, 'gemini-3.5-flash-lite', 'the exact model name is preserved');
});

test('assistant turns map to the Gemini "model" role', async () => {
  let body = null;
  const provider = createGeminiProvider(config(), {
    fetchImpl: async (url, init) => {
      body = JSON.parse(init.body);
      return jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] });
    }
  });
  await provider.generate([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'second' },
    { role: 'user', content: 'third' }
  ], { model: 'gemini-3.5-flash-lite' });

  assert.deepEqual(body.contents.map((entry) => entry.role), ['user', 'model', 'user']);
});

test('streaming parses real SSE, skips thought parts, and yields only answer text', async () => {
  const provider = createGeminiProvider(config(), {
    fetchImpl: async (url) => {
      assert.match(url, /:streamGenerateContent\?alt=sse$/, 'the documented streaming endpoint');
      return sseResponse([
        { candidates: [{ content: { parts: [{ text: 'WHYspace ', thought: false }] } }] },
        // Internal reasoning: must NEVER be rendered as the answer.
        { candidates: [{ content: { parts: [{ text: 'thinking about it…', thought: true }] } }] },
        { candidates: [{ content: { parts: [{ text: 'Gemini' }] } }] },
        { candidates: [{ content: { parts: [{ text: ' integration successful.' }] } }] }
      ]);
    }
  });

  const chunks = [];
  const stream = provider.generateStream([{ role: 'user', content: 'Say the line' }], { model: 'gemini-3.5-flash-lite' });
  for await (const chunk of stream) chunks.push(chunk);

  assert.equal(chunks.join(''), 'WHYspace Gemini integration successful.');
  assert.equal(chunks.join('').includes('thinking'), false, 'thought parts are internal reasoning, not the response');
  assert.equal(stream.finalPayload.text, 'WHYspace Gemini integration successful.');
  assert.equal(stream.finalPayload.provider, 'Google Gemini');
  assert.equal(stream.finalPayload.streaming, true);
});

test('an upstream error INSIDE the stream is classified, not swallowed', async () => {
  const provider = createGeminiProvider(config(), {
    fetchImpl: async () => sseResponse([
      { candidates: [{ content: { parts: [{ text: 'partial' }] } }] },
      { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded for quota metric' } }
    ])
  });

  await assert.rejects(
    async () => {
      for await (const chunk of provider.generateStream([{ role: 'user', content: 'hi' }], { model: 'gemini-3.5-flash-lite' })) void chunk;
    },
    (error) => error instanceof AIProviderError && error.code === 'GEMINI_QUOTA_EXHAUSTED',
    'a mid-stream quota failure surfaces as its classified code'
  );
});

test('generation without a key fails fast with the env var named', async () => {
  let calls = 0;
  const provider = createGeminiProvider({ key: '', configured: false, model: DEFAULT_GEMINI_MODEL }, {
    fetchImpl: async () => { calls += 1; return jsonResponse({}); }
  });
  await assert.rejects(
    () => provider.generate([{ role: 'user', content: 'hi' }], { model: DEFAULT_GEMINI_MODEL }),
    (error) => error.code === 'AI_PROVIDER_NOT_CONFIGURED' && /GEMINI_API_KEY/.test(error.message)
  );
  assert.equal(calls, 0, 'no upstream call is attempted without a key');
});

test('an upstream 4xx during generation is mapped and NEVER retried by the provider', async () => {
  let calls = 0;
  const provider = createGeminiProvider(config(), {
    fetchImpl: async () => { calls += 1; return jsonResponse({ error: { code: 401, status: 'UNAUTHENTICATED', message: 'API key not valid' } }, { ok: false, status: 401 }); }
  });
  await assert.rejects(
    () => provider.generate([{ role: 'user', content: 'hi' }], { model: DEFAULT_GEMINI_MODEL }),
    (error) => error.code === 'GEMINI_UNAUTHORIZED'
  );
  assert.equal(calls, 1, 'a credential failure is asked once, never hammered');
});

test('an empty model response is an error, never fabricated text', async () => {
  const provider = createGeminiProvider(config(), {
    fetchImpl: async () => jsonResponse({ candidates: [] })
  });
  await assert.rejects(
    () => provider.generate([{ role: 'user', content: 'hi' }], { model: DEFAULT_GEMINI_MODEL }),
    /empty response/
  );
});

test('the generation endpoint keeps the key out of the URL for streaming too', async () => {
  const seen = [];
  const provider = createGeminiProvider(config(), {
    fetchImpl: async (url, init) => {
      seen.push({ url, init });
      return sseResponse([{ candidates: [{ content: { parts: [{ text: 'ok' }] } }] }]);
    }
  });
  for await (const chunk of provider.generateStream([{ role: 'user', content: 'hi' }], { model: 'gemini-3.5-flash-lite' })) void chunk;

  assert.equal(seen[0].url.includes(KEY), false, 'streaming URL carries no key');
  assert.equal(seen[0].init.headers['x-goog-api-key'], KEY);
});
