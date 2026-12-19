// server/groq.mjs — the Groq provider: configuration, model discovery,
// health, and error classification. Generation runs through the OpenAI SDK
// client built HERE (official OpenAI-compatible protocol), so these tests
// pin everything the SDK does NOT guarantee:
//   1. the key is read ONLY from GROQ_API_KEY and handed to the client
//      explicitly — the SDK's own env fallback can never engage;
//   2. discovery uses the official /openai/v1/models endpoint and keeps only
//      ACTIVE text-in/text-out chat models (audio → transcription, text →
//      speech, and guardrail classifiers are dropped);
//   3. every failure maps to fixed, safe copy with a classified code, with a
//      temporary rate limit told apart from an EXHAUSTED free-plan quota;
//   4. NOTHING is retried on 4xx (keys and quota are never hammered); one
//      bounded retry exists only for transport failures on the free listing;
//   5. the client is built with maxRetries: 0 — WHYspace never auto-retries
//      a provider failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_GROQ_MODEL,
  GROQ_API_KEY_ENV,
  GROQ_MODELS_URL,
  createGroqClient,
  createGroqHealthChecker,
  createGroqModelLister,
  isChatModel,
  readGroqConfig,
  toGroqProviderError
} from './groq.mjs';
import { AIProviderError } from './aiProvider.mjs';

const KEY = 'groq_test_key_never_real';
const config = (overrides = {}) => ({ key: KEY, configured: true, model: DEFAULT_GROQ_MODEL, baseURL: 'https://api.groq.com/openai/v1', ...overrides });

// --- configuration ----------------------------------------------------------

test('the key is read from GROQ_API_KEY alone, and only `configured` is safe', () => {
  const found = readGroqConfig({ GROQ_API_KEY: ` ${KEY} `, GROQ_MODEL: 'openai/gpt-oss-120b' });
  assert.equal(found.configured, true);
  assert.equal(found.key, KEY);
  assert.equal(found.model, 'openai/gpt-oss-120b', 'env override wins');
  assert.equal(found.keyEnv, GROQ_API_KEY_ENV);
  assert.equal(found.baseURL, 'https://api.groq.com/openai/v1');

  const ignored = readGroqConfig({ GROQ_KEY: KEY, OPENAI_API_KEY: KEY });
  assert.equal(ignored.configured, false, 'a key under any other name is ignored');
  assert.equal(ignored.model, DEFAULT_GROQ_MODEL);

  assert.equal(readGroqConfig({ GROQ_API_KEY: '  ' }).configured, false, 'whitespace is not a key');
});

test('the SDK client is built only with a key, explicitly, and never retries', () => {
  assert.equal(createGroqClient({ key: '', configured: false }), null, 'no key → no client (the SDK can never fall back to another env key)');
  const client = createGroqClient(config());
  assert.ok(client, 'a configured key produces a client');
  assert.equal(client.maxRetries, 0, 'WHYspace — not the SDK — decides about retrying');
  assert.equal(client.baseURL, 'https://api.groq.com/openai/v1');
});

// --- model discovery --------------------------------------------------------

const listingResponse = (data, init = {}) => ({
  ok: init.ok ?? true,
  status: init.status ?? 200,
  json: async () => ({ data })
});

test('discovery keeps ONLY active text-in/text-out chat models', async () => {
  const lister = createGroqModelLister({
    fetchImpl: async () => listingResponse([
      { id: 'openai/gpt-oss-20b', active: true, input_modalities: ['text'], output_modalities: ['text'], supported_features: ['tools'], context_window: 131072 },
      { id: 'qwen/qwen3.8-27b', active: true, input_modalities: ['text', 'image'], output_modalities: ['text'] },
      // Dropped by the modality rule:
      { id: 'whisper-large-v3', active: true, input_modalities: ['audio'], output_modalities: ['transcription'] },
      { id: 'canopylabs/orpheus-v1-english', active: true, input_modalities: ['text'], output_modalities: ['speech'] },
      // Dropped explicitly: a guardrail classifier, not a chat model.
      { id: 'meta-llama/llama-prompt-guard-2-22m', active: true, input_modalities: ['text'], output_modalities: ['text'] },
      // Dropped: inactive.
      { id: 'retired-model', active: false, input_modalities: ['text'], output_modalities: ['text'] }
    ])
  });

  const listing = await lister(config());
  assert.equal(listing.status, 'ONLINE');
  assert.deepEqual(listing.models.map((entry) => entry.name), ['openai/gpt-oss-20b', 'qwen/qwen3.8-27b']);
  assert.equal(listing.modelsParsed, true);
  assert.equal(listing.keyConfigured, true);
  assert.equal(listing.keyEnv, 'GROQ_API_KEY');
  // Model names are preserved EXACTLY, context window surfaced as info.
  assert.equal(listing.models[0].parameterSize, '131072 ctx');
  assert.deepEqual(listing.models[0].capabilities, ['tools']);
});

test('the key goes in the Authorization HEADER, never in the URL', async () => {
  const seen = [];
  const lister = createGroqModelLister({
    fetchImpl: async (url, init) => { seen.push({ url, init }); return listingResponse([]); }
  });
  await lister(config(), { refresh: true });

  assert.equal(seen.length, 1);
  assert.match(seen[0].url, /^https:\/\/api\.groq\.com\/openai\/v1\/models$/, 'the official models endpoint');
  assert.equal(seen[0].url.includes(KEY), false, 'the key is NOT in the URL');
  assert.equal(seen[0].init.headers.Authorization, `Bearer ${KEY}`);
});

test('a 401/403 credential failure is classified, and NEVER retried', async () => {
  let calls = 0;
  const lister = createGroqModelLister({
    fetchImpl: async () => { calls += 1; return listingResponse([], { ok: false, status: 401 }); }
  });
  const first = await lister(config());
  assert.equal(calls, 1, 'no retry on a credential failure');
  assert.equal(first.code, 'GROQ_UNAUTHORIZED');
  assert.match(first.message, /GROQ_API_KEY/, 'the message names the exact env var');
  assert.equal(first.status, 'OFFLINE');
  assert.equal(first.models.length, 0, 'a failed listing is never a hollow success');

  // Failure cache: asking again does NOT re-hit upstream.
  await lister(config());
  assert.equal(calls, 1);

  // Only an explicit refresh re-asks.
  await lister(config(), { refresh: true });
  assert.equal(calls, 2);
});

test('a 429 on listing is a rate limit, and is not retried either', async () => {
  let calls = 0;
  const lister = createGroqModelLister({
    fetchImpl: async () => { calls += 1; return listingResponse([], { ok: false, status: 429 }); }
  });
  const listing = await lister(config());
  assert.equal(calls, 1, 'quota/rate failures are never hammered');
  assert.equal(listing.code, 'GROQ_RATE_LIMITED');
  assert.match(listing.message, /Try again in a moment/);
});

test('a transport failure gets exactly ONE bounded retry, then reports offline', async () => {
  let calls = 0;
  const lister = createGroqModelLister({
    fetchImpl: async () => { calls += 1; throw new Error('fetch failed'); }
  });
  const listing = await lister(config());
  assert.equal(calls, 2, 'one retry for a transport failure, no more');
  assert.equal(listing.code, 'GROQ_OFFLINE');
});

test('an unconfigured key never fetches and names GROQ_API_KEY', async () => {
  let calls = 0;
  const lister = createGroqModelLister({ fetchImpl: async () => { calls += 1; return listingResponse([]); } });
  const listing = await lister({ key: '', configured: false });
  assert.equal(calls, 0);
  assert.equal(listing.code, 'AI_PROVIDER_NOT_CONFIGURED');
  assert.match(listing.message, /GROQ_API_KEY/);
  assert.equal(listing.keyConfigured, false);
});

test('the listing cache is keyed by the key, not by the model', async () => {
  let clock = 5_000;
  let calls = 0;
  const lister = createGroqModelLister({
    ttlMs: 30_000,
    now: () => clock,
    fetchImpl: async () => { calls += 1; return listingResponse([{ id: 'openai/gpt-oss-20b', active: true, input_modalities: ['text'], output_modalities: ['text'] }]); }
  });

  await lister(config());
  clock += 10_000;
  await lister(config({ model: 'a_different_model' }));
  assert.equal(calls, 1, 'the listing depends on the ACCOUNT, not on the model');

  await lister(config({ key: 'other_account_key' }));
  assert.equal(calls, 2, 'a different key is a different account and must be re-fetched');
});

test('isChatModel is the single filter rule', () => {
  assert.equal(isChatModel({ id: 'a', active: true, input_modalities: ['text'], output_modalities: ['text'] }), true);
  // The rule is "produces TEXT" — a speech-only output (TTS) is unusable for
  // chat, while a hypothetical text+speech output could still answer in text.
  assert.equal(isChatModel({ id: 'a', active: true, input_modalities: ['text'], output_modalities: ['speech'] }), false, 'text→speech is TTS');
  assert.equal(isChatModel({ id: 'a', active: true, input_modalities: ['audio'], output_modalities: ['text'] }), false, 'audio→text is STT');
  assert.equal(isChatModel({ id: 'a', active: true, input_modalities: ['audio'], output_modalities: ['transcription'] }), false, 'audio→transcription is STT');
  assert.equal(isChatModel({ id: 'a', active: false, input_modalities: ['text'], output_modalities: ['text'] }), false, 'inactive models are hidden');
  assert.equal(isChatModel({ id: 'meta-llama/llama-prompt-guard-2-22m', active: true, input_modalities: ['text'], output_modalities: ['text'] }), false, 'guardrail classifiers are not chat models');
  assert.equal(isChatModel({ id: '', active: true }), false);
  // Missing modality arrays are tolerated (the endpoint may omit them) as
  // long as the id is real and the model is active.
  assert.equal(isChatModel({ id: 'some-chat-model', active: true }), true);
  assert.equal(isChatModel(null), false);
});

// --- health -----------------------------------------------------------------

test('health rides on the SAME listing and reports model availability honestly', async () => {
  let calls = 0;
  const lister = createGroqModelLister({
    fetchImpl: async () => { calls += 1; return listingResponse([{ id: 'openai/gpt-oss-20b', active: true, input_modalities: ['text'], output_modalities: ['text'] }]); }
  });
  const health = createGroqHealthChecker({ lister });

  const known = await health(config(), { model: 'openai/gpt-oss-20b' });
  assert.equal(known.status, 'ONLINE');
  assert.equal(known.modelAvailable, true);
  assert.equal(known.keyEnv, 'GROQ_API_KEY');

  const unknown = await health(config(), { model: 'some/removed-model' });
  assert.equal(unknown.status, 'ONLINE', 'reachability and model availability are separate facts');
  assert.equal(unknown.modelAvailable, false, 'an unlisted model is reported, not hidden');
  assert.equal(calls, 1, 'health shares the listing cache');

  const offline = await createGroqHealthChecker({
    lister: async () => ({ status: 'OFFLINE', code: 'GROQ_UNAUTHORIZED', message: 'Groq rejected the API key. Check GROQ_API_KEY in .env.' })
  })(config(), { model: 'openai/gpt-oss-20b' });
  assert.equal(offline.status, 'OFFLINE');
  assert.equal(offline.code, 'GROQ_UNAUTHORIZED');
});

// --- error classification ---------------------------------------------------

const sdkError = (status, body = null) => {
  const error = new Error(body?.error?.message || 'upstream failure');
  error.status = status;
  if (body) error.error = body.error;
  return error;
};

test('credential failures name GROQ_API_KEY and never echo upstream text', () => {
  const mapped = toGroqProviderError(sdkError(401, { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  assert.ok(mapped instanceof AIProviderError);
  assert.equal(mapped.code, 'GROQ_UNAUTHORIZED');
  assert.match(mapped.message, /GROQ_API_KEY/);
  assert.equal(mapped.message.includes('Invalid API Key'), false, 'raw upstream text never reaches a dialog');
});

test('429 is split into a temporary rate limit vs an EXHAUSTED free-plan quota', () => {
  const rateLimited = toGroqProviderError(sdkError(429, { error: { message: 'Rate limit reached for request', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' } }));
  assert.equal(rateLimited.code, 'GROQ_RATE_LIMITED');
  assert.match(rateLimited.message, /Wait a moment/);

  const exhausted = toGroqProviderError(sdkError(429, { error: { message: 'Usage limit reached for free tier', type: 'tokens', code: 'insufficient_quota' } }));
  assert.equal(exhausted.code, 'GROQ_QUOTA_EXHAUSTED', 'a used-up quota is NOT called a rate limit');
  assert.match(exhausted.message, /free-plan quota/);
  assert.equal(exhausted.message.includes('add credits'), false, 'never suggests a paid path');

  // Some gateways signal quota with a plain 402-style payload but no status:
  const quotaNoStatus = toGroqProviderError(new Error('insufficient_quota'));
  assert.equal(quotaNoStatus.code, 'GROQ_QUOTA_EXHAUSTED', 'quota wording alone is enough to classify');
});

test('model-not-found, rejected, offline, timeout and 5xx each keep their own code', () => {
  assert.equal(toGroqProviderError(sdkError(404, { error: { message: 'model_not_found', code: 'model_not_found' } })).code, 'GROQ_MODEL_NOT_FOUND');
  assert.equal(toGroqProviderError(sdkError(400, { error: { message: 'messages is required', type: 'invalid_request_error' } })).code, 'GROQ_REQUEST_REJECTED');
  assert.equal(toGroqProviderError(new TypeError('fetch failed')).code, 'GROQ_OFFLINE');
  assert.equal(toGroqProviderError(new Error('Request timed out.')).code, 'GROQ_TIMEOUT');
  assert.equal(toGroqProviderError(sdkError(500)).code, 'GROQ_UNAVAILABLE');
  assert.equal(toGroqProviderError(sdkError(418)).code, 'GROQ_UNAVAILABLE', 'an unknown status still gets safe copy');

  const original = new AIProviderError('GROQ_TIMEOUT', 'fixed copy', 504);
  assert.equal(toGroqProviderError(original), original, 'already-classified errors pass through');
});
