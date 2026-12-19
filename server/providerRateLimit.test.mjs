// server/providerRateLimit.test.mjs — provider rate-limit reliability:
//
//   1. CLASSIFICATION — Gemini and Groq 429s are split into the failure
//      they actually are: per-minute (RPM/TPM), per-DAY quota, plan quota,
//      billing, auth, oversized (Groq 413), and temporary availability.
//      A daily window must never inherit the "wait a moment" minute copy.
//   2. RETRY METADATA — Retry-After (header + Google/Groq prose), Google's
//      details[].reason, Groq's x-ratelimit-* counters, request ids: all
//      captured as sanitized scalars on AIProviderError.meta.
//   3. RETRY GATE — provider-requested delays block early retries for
//      exactly the requested window (clamped 1s–3600s), per provider, with
//      an injectable clock (no sleeps).
//   4. DIAGNOSTIC SANITIZER — the log line carries whitelisted scalars
//      only: never keys, headers, bodies, prompts, memories, or raw
//      upstream text.
//
// Everything runs against fixture errors — no network, no real key, no
// conversation content anywhere in this file.

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  AIProviderError,
  parseRetryAfterFromMessage,
  parseRetryAfterSeconds,
  readHeaderValue
} from './aiProvider.mjs';
import { createGeminiProvider, toGeminiProviderError } from './gemini.mjs';
import { toGroqProviderError } from './groq.mjs';
import { createRetryGate } from './retryGate.mjs';
import { logProviderDiagnostic, sanitizeProviderDiagnostic } from './providerDiagnostics.mjs';

// --- fixtures ---------------------------------------------------------------

const sdkError = (status, body = null, headers = null) => {
  const error = new Error(body?.error?.message || 'upstream failure');
  error.status = status;
  if (body) error.error = body.error;
  if (headers) error.headers = headers;
  return error;
};

const geminiError = (status, body = null, extra = {}) => {
  const error = new Error(body?.message || 'upstream failure');
  error.status = status;
  if (body) error.error = body;
  return Object.assign(error, extra);
};

// --- 1. classification -------------------------------------------------------

test('Gemini: per-minute waits, per-day never inherits the minute copy', () => {
  const minute = toGeminiProviderError(geminiError(429, {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message: 'GenerateRequestsPerMinutePerProject has been exceeded. Please try again in 47s',
    details: [{ reason: 'RATE_LIMIT_EXCEEDED', quotaMetric: 'generate_requests_per_minute' }]
  }));
  assert.equal(minute.code, 'GEMINI_RATE_LIMITED');
  assert.equal(minute.meta.limitType, 'MINUTE');
  assert.equal(minute.meta.limitKind, 'RPM');
  assert.equal(minute.meta.retryAfterSec, 47, 'the "try again in 47s" prose is preserved');
  assert.equal(minute.meta.upstreamReason, 'RATE_LIMIT_EXCEEDED');
  assert.equal(minute.meta.httpStatus, 429);
  assert.match(minute.message, /Wait a moment/);

  const day = toGeminiProviderError(geminiError(429, {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message: 'GenerateRequestsPerDayPerProject has been exceeded. Please try again in 53000s',
    details: [{ reason: 'QUOTA_EXCEEDED', quotaMetric: 'generate_requests_per_day' }]
  }));
  assert.equal(day.code, 'GEMINI_QUOTA_EXHAUSTED', 'a daily window is a quota exhaustion');
  assert.equal(day.meta.limitType, 'DAY');
  assert.match(day.message, /resets later today/, 'never "wait a moment" for a daily limit');
});

test('Gemini: a daily message carrying rate-limit WORDING is still classified daily', () => {
  // Google can append rate-limit-ish tokens to a per-day message; DAY is
  // decided first so the user is never told to "wait a moment" for a
  // limit that only clears hours later.
  const mixed = toGeminiProviderError(geminiError(429, {
    code: 429,
    status: 'RESOURCE_EXHAUSTED',
    message: 'Rate limit exceeded: quota metric generate_requests_per_day has been exceeded for the project',
    details: [{ reason: 'QUOTA_EXCEEDED' }]
  }));
  assert.equal(mixed.code, 'GEMINI_QUOTA_EXHAUSTED');
  assert.equal(mixed.meta.limitType, 'DAY');
});

test('Gemini: the classic fixtures still classify exactly as before', () => {
  const rateLimited = toGeminiProviderError(geminiError(429, {
    code: 429,
    message: 'Resource has been exhausted (e.g. check quota). Per-minute rate limit exceeded',
    status: 'RESOURCE_EXHAUSTED'
  }));
  assert.equal(rateLimited.code, 'GEMINI_RATE_LIMITED');
  assert.match(rateLimited.message, /Wait a moment/);

  const exhausted = toGeminiProviderError(geminiError(429, {
    code: 429,
    message: 'Quota exceeded for quota metric',
    status: 'RESOURCE_EXHAUSTED'
  }));
  assert.equal(exhausted.code, 'GEMINI_QUOTA_EXHAUSTED');
  assert.match(exhausted.message, /free-tier quota is used up/);
  assert.equal(exhausted.message.includes('billing enabled'), false);
});

test('Gemini: billing, auth, model-not-found, oversized, 5xx keep distinct codes', () => {
  const billing = toGeminiProviderError(geminiError(403, { code: 403, status: 'PERMISSION_DENIED', message: 'Gemini 4.0 Pro requires numeric billing to be enabled.' }));
  assert.equal(billing.code, 'GEMINI_PAID_TIER_REQUIRED');
  assert.equal(billing.meta.limitKind, 'BILLING');

  const auth = toGeminiProviderError(geminiError(401, { code: 401, status: 'UNAUTHENTICATED', message: 'API key not valid' }));
  assert.equal(auth.code, 'GEMINI_UNAUTHORIZED');

  const missing = toGeminiProviderError(geminiError(404, { code: 404, status: 'NOT_FOUND', message: 'models/unknown is not found' }));
  assert.equal(missing.code, 'GEMINI_MODEL_NOT_FOUND');

  const oversized = toGeminiProviderError(geminiError(400, { code: 400, status: 'INVALID_ARGUMENT', message: 'The request size 2.1 MB exceeds the maximum size of 1 MB' }));
  assert.equal(oversized.code, 'GEMINI_REQUEST_REJECTED', 'oversized keeps the rejected code');
  assert.match(oversized.message, /Shorten the conversation/, 'but with the size-specific fix');
  assert.equal(oversized.meta.limitType, 'SIZE');

  const plainRejected = toGeminiProviderError(geminiError(400, { code: 400, status: 'INVALID_ARGUMENT', message: 'contents is required' }));
  assert.equal(plainRejected.code, 'GEMINI_REQUEST_REJECTED');
  assert.match(plainRejected.message, /Adjust your prompt/);

  assert.equal(toGeminiProviderError(geminiError(503)).code, 'GEMINI_UNAVAILABLE');
  assert.equal(toGeminiProviderError(geminiError(418)).code, 'GEMINI_UNAVAILABLE');
});

test('Groq: TPM minute, RPD day, plan quota, 413, billing — five distinct failures', () => {
  const tpm = toGroqProviderError(sdkError(429, {
    error: {
      message: 'Rate limit reached for model openai/gpt-oss-20b on tokens per minute (TPM): Limit 8000, Used 8000, Requested 9500. Please try again in 4.1s',
      type: 'tokens',
      code: 'rate_limit_exceeded'
    }
  }, {
    'retry-after': '4',
    'x-ratelimit-remaining-requests': '997',
    'x-ratelimit-remaining-tokens': '0',
    'x-ratelimit-reset-requests': '30',
    'x-ratelimit-reset-tokens': '4',
    'x-request-id': 'req_abc123'
  }));
  assert.equal(tpm.code, 'GROQ_RATE_LIMITED');
  assert.equal(tpm.meta.limitType, 'MINUTE');
  assert.equal(tpm.meta.limitKind, 'TPM');
  assert.equal(tpm.meta.retryAfterSec, 4, 'the Retry-After header wins over the prose');
  assert.equal(tpm.meta.remainingTokens, 0);
  assert.equal(tpm.meta.remainingRequests, 997);
  assert.equal(tpm.meta.resetTokens, 4);
  assert.equal(tpm.meta.requestId, 'req_abc123');
  assert.equal(tpm.meta.httpStatus, 429);
  assert.match(tpm.message, /Wait a moment/);

  // Groq reuses rate_limit_exceeded for the per-day counter too — the
  // message wording must send it to the DAILY code, not the minute copy.
  const rpd = toGroqProviderError(sdkError(429, {
    error: {
      message: 'Rate limit reached for model openai/gpt-oss-20b on requests per day (RPD): Limit 1000, Used 1000. Please try again in 53000s',
      type: 'requests',
      code: 'rate_limit_exceeded'
    }
  }));
  assert.equal(rpd.code, 'GROQ_DAILY_QUOTA_EXHAUSTED');
  assert.equal(rpd.meta.limitType, 'DAY');
  assert.match(rpd.message, /resets later today/, 'a daily limit never says "wait a moment"');

  const plan = toGroqProviderError(sdkError(429, { error: { message: 'Usage limit reached for free tier', type: 'tokens', code: 'insufficient_quota' } }));
  assert.equal(plan.code, 'GROQ_QUOTA_EXHAUSTED');
  assert.equal(plan.meta.limitType, 'PLAN');

  const tooLarge = toGroqProviderError(sdkError(413, { error: { message: 'Request too large for model. Limit 8000 tokens per minute, Requested 8039', type: 'invalid_request_error', code: 'request_too_large' } }));
  assert.equal(tooLarge.code, 'GROQ_REQUEST_TOO_LARGE', '413 is not a temporary availability problem');
  assert.equal(tooLarge.status, 413);

  const billing = toGroqProviderError(sdkError(402, { error: { message: 'Payment required for this request', type: 'invalid_request_error', code: 'billing_required' } }));
  assert.equal(billing.code, 'GROQ_BILLING_REQUIRED');
  assert.equal(billing.status, 402);
  assert.equal(billing.meta.limitKind, 'BILLING');
});

test('Groq: a 429 that MENTIONS billing is still a rate limit — never a billing failure', () => {
  // Observed live (2026-11-12): Groq's 429 text carried plan/billing
  // wording while the code was rate_limit_exceeded — filing it as billing
  // answered the UI with HTTP 402 and armed the retry gate under the wrong
  // code. A 429 is BY DEFINITION a rate/quota condition.
  const mapped = toGroqProviderError(sdkError(429, {
    error: {
      message: 'You exceeded your current quota, please check your plan and billing details. Please try again in 13s.',
      type: 'tokens',
      code: 'rate_limit_exceeded'
    }
  }));
  assert.equal(mapped.code, 'GROQ_RATE_LIMITED', 'a 429 is always a rate/quota condition');
  assert.equal(mapped.status, 429, 'and answers 429, never 402');
  assert.equal(mapped.meta.retryAfterSec, 13, 'the provider-requested wait is still preserved for the gate');

  // Billing still classifies on its own statuses, and a plain key
  // rejection is still auth:
  const billing403 = toGroqProviderError(sdkError(403, { error: { message: 'Payment required: add credits to continue', type: 'invalid_request_error', code: 'billing_required' } }));
  assert.equal(billing403.code, 'GROQ_BILLING_REQUIRED');
  const auth = toGroqProviderError(sdkError(401, { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  assert.equal(auth.code, 'GROQ_UNAUTHORIZED', 'a plain key rejection stays auth');
});

test('Groq: auth / model / rejected / unavailable keep their existing codes', () => {
  const auth = toGroqProviderError(sdkError(401, { error: { message: 'Invalid API Key', type: 'invalid_request_error', code: 'invalid_api_key' } }));
  assert.equal(auth.code, 'GROQ_UNAUTHORIZED');
  assert.match(auth.message, /GROQ_API_KEY/);
  assert.equal(auth.message.includes('Invalid API Key'), false);

  assert.equal(toGroqProviderError(sdkError(404, { error: { message: 'model_not_found', code: 'model_not_found' } })).code, 'GROQ_MODEL_NOT_FOUND');
  assert.equal(toGroqProviderError(sdkError(400, { error: { message: 'messages is required', type: 'invalid_request_error' } })).code, 'GROQ_REQUEST_REJECTED');
  assert.equal(toGroqProviderError(sdkError(500)).code, 'GROQ_UNAVAILABLE');
  assert.equal(toGroqProviderError(sdkError(418)).code, 'GROQ_UNAVAILABLE');
  assert.equal(toGroqProviderError(new TypeError('fetch failed')).code, 'GROQ_OFFLINE');
  assert.equal(toGroqProviderError(new Error('Request timed out.')).code, 'GROQ_TIMEOUT');
  assert.equal(toGroqProviderError(new Error('insufficient_quota')).code, 'GROQ_QUOTA_EXHAUSTED', 'quota wording alone still classifies');

  const original = new AIProviderError('GROQ_TIMEOUT', 'fixed copy', 504);
  assert.equal(toGroqProviderError(original), original, 'already-classified errors pass through');
});

// --- 2. retry metadata extraction -------------------------------------------

test('readHeaderValue: all three header shapes, case-insensitive, named field only', () => {
  assert.equal(readHeaderValue({ 'Retry-After': ' 12 ' }, 'retry-after'), '12', 'plain object, any casing');
  assert.equal(readHeaderValue({ 'RETRY-AFTER': '7' }, 'retry-after'), '7');
  assert.equal(readHeaderValue([['Retry-After', '3']], 'retry-after'), '3', 'array of pairs');
  assert.equal(readHeaderValue({ get: (n) => (n === 'retry-after' ? '9' : null) }, 'retry-after'), '9', 'Headers-like');
  assert.equal(readHeaderValue({ 'x-other': '1' }, 'retry-after'), null, 'absent → null');
  assert.equal(readHeaderValue(null, 'retry-after'), null);
  assert.equal(readHeaderValue(undefined, 'retry-after'), null);
  assert.equal(readHeaderValue('not-headers', 'retry-after'), null);
});

test('parseRetryAfterSeconds: delta-seconds, HTTP-date, unusable → null', () => {
  assert.equal(parseRetryAfterSeconds('19'), 19);
  assert.equal(parseRetryAfterSeconds('19.41'), 20, 'ceil: never under-wait');
  assert.equal(parseRetryAfterSeconds(4), 4);
  assert.equal(parseRetryAfterSeconds('0'), 0, '0 means "immediately", not "no value"');
  assert.equal(parseRetryAfterSeconds(''), null);
  assert.equal(parseRetryAfterSeconds(null), null);
  assert.equal(parseRetryAfterSeconds('not-a-date'), null, 'unusable → null, never a guessed delay');
  const future = new Date(Date.now() + 90_000).toUTCString();
  const seconds = parseRetryAfterSeconds(future);
  assert.ok(seconds >= 89 && seconds <= 91, `HTTP-date parsed to ~90s, got ${seconds}`);
  assert.equal(parseRetryAfterSeconds(new Date(Date.now() - 60_000).toUTCString()), 0, 'a past date means retry now');
});

test('parseRetryAfterFromMessage: the provider prose form, ceil, null when silent', () => {
  assert.equal(parseRetryAfterFromMessage('Rate limit reached ... Please try again in 19.41s'), 20);
  assert.equal(parseRetryAfterFromMessage('Please try again in 33s'), 33);
  assert.equal(parseRetryAfterFromMessage('retry in 5 seconds'), 5);
  assert.equal(parseRetryAfterFromMessage('no timing here at all'), null);
  assert.equal(parseRetryAfterFromMessage(undefined), null);
  assert.equal(parseRetryAfterFromMessage(''), null);
});

test('toGroqProviderError: prose delay lands in meta when no header arrived', () => {
  const mapped = toGroqProviderError(sdkError(429, {
    error: { message: 'Rate limit reached for model m on requests per minute (RPM): Limit 30, Used 30. Please try again in 19.41s', type: 'rate_limit_exceeded', code: 'rate_limit_exceeded' }
  }));
  assert.equal(mapped.code, 'GROQ_RATE_LIMITED');
  assert.equal(mapped.meta.limitKind, 'RPM');
  assert.equal(mapped.meta.retryAfterSec, 20, 'prose parsed and ceiled');
});

test('Gemini generate(): a 429 with Retry-After + request id carries both in meta', async () => {
  const provider = createGeminiProvider(
    { key: 'gemini_test_key_never_real', configured: true, model: 'gemini-3.5-flash-lite' },
    {
      fetchImpl: async () => ({
        ok: false,
        status: 429,
        headers: { 'retry-after': '19', 'x-goog-request-id': 'req_g-123' },
        json: async () => ({
          error: {
            code: 429,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Resource has been exhausted (e.g. check quota). Per-minute rate limit exceeded',
            details: [{ reason: 'RATE_LIMIT_EXCEEDED' }]
          }
        })
      })
    }
  );
  await assert.rejects(
    () => provider.generate([{ role: 'user', content: 'hi' }], { model: 'gemini-3.5-flash-lite' }),
    (error) => {
      assert.ok(error instanceof AIProviderError);
      assert.equal(error.code, 'GEMINI_RATE_LIMITED');
      assert.equal(error.meta.retryAfterSec, 19, 'Retry-After header captured at the edge');
      assert.equal(error.meta.requestId, 'req_g-123');
      assert.equal(error.meta.upstreamReason, 'RATE_LIMIT_EXCEEDED');
      return true;
    }
  );
});

// --- 3. retry gate -----------------------------------------------------------

test('retry gate: blocks for exactly the requested window, per provider', () => {
  let clock = 1_000_000;
  const gate = createRetryGate({ now: () => clock });

  assert.deepEqual(gate.check('groq'), { blocked: false }, 'no cooldown on record');

  assert.equal(gate.set('groq', 19, 'GROQ_RATE_LIMITED'), 19);
  assert.deepEqual(gate.check('groq'), { blocked: true, retryAfter: 19, seconds: 19, code: 'GROQ_RATE_LIMITED' });

  // Isolation: other providers are untouched by Groq's cooldown.
  assert.deepEqual(gate.check('gemini'), { blocked: false });
  assert.deepEqual(gate.check('ollama'), { blocked: false });

  clock += 10_000;
  assert.equal(gate.check('groq').retryAfter, 9, 'remaining seconds count down');

  clock += 9_000;
  assert.deepEqual(gate.check('groq'), { blocked: false }, 'expiry releases the gate');
  assert.deepEqual(gate.check('groq'), { blocked: false }, 'and stays released');

  // Clamping: a fraction of a second floors to 1s; an hour+ caps at 3600s.
  assert.equal(gate.set('gemini', 0.2), 1);
  assert.equal(gate.check('gemini').retryAfter, 1);
  assert.equal(gate.set('gemini', 90_000), 3600);

  // Unusable input never arms a gate (no synthetic delays).
  assert.equal(gate.set('gemini', 'soon'), null);
  assert.equal(gate.set('gemini', Number.NaN), null);
  assert.equal(gate.set(null, 5), null);

  assert.equal(gate.clear('groq'), false, 'nothing to clear');
  gate.set('groq', 30, 'GROQ_RATE_LIMITED');
  assert.equal(gate.clear('groq'), true);
  assert.deepEqual(gate.check('groq'), { blocked: false });
});

test('retry gate: a code-less set still blocks, and returns no code', () => {
  let clock = 0;
  const gate = createRetryGate({ now: () => clock });
  gate.set('groq', 10);
  assert.deepEqual(gate.check('groq'), { blocked: true, retryAfter: 10, seconds: 10, code: null });
});

// --- 4. diagnostic sanitizer -------------------------------------------------

test('diagnostic sanitizer: whitelisted scalars only — secrets and content never escape', () => {
  const safe = sanitizeProviderDiagnostic({
    provider: 'groq',
    model: 'openai/gpt-oss-20b',
    transport: 'stream',
    httpStatus: 429,
    code: 'GROQ_RATE_LIMITED',
    upstreamType: 'tokens',
    upstreamCode: 'rate_limit_exceeded',
    retryAfterSec: 19,
    remainingTokens: 0,
    requestId: 'req_abc',
    inputTokenEstimate: 2411,
    // --- everything below must be DROPPED ---
    apiKey: 'gsk_secret_key_never_log',
    authorization: 'Bearer gsk_secret_key_never_log',
    headers: { 'x-goog-api-key': 'AIza_secret_never_log' },
    message: 'raw upstream text AIza_secret_never_log',
    prompt: 'the whole user prompt',
    content: 'conversation text',
    memories: ['private memory'],
    systemPrompt: 'persona text',
    stack: 'Error: at somewhere'
  });

  assert.deepEqual(
    Object.keys(safe).sort(),
    ['at', 'code', 'httpStatus', 'inputTokenEstimate', 'model', 'provider', 'remainingTokens', 'requestId', 'retryAfterSec', 'transport', 'upstreamCode', 'upstreamType'].sort(),
    'exactly the whitelisted fields + the generated timestamp'
  );
  assert.equal(typeof safe.at, 'string');
  assert.ok(safe.at.includes('T'), 'an ISO timestamp is always present');

  const dumped = JSON.stringify(safe);
  for (const leak of ['gsk_secret', 'AIza_secret', 'Bearer', 'conversation text', 'persona text', 'private memory', 'raw upstream']) {
    assert.equal(dumped.includes(leak), false, `"${leak}" must never appear in a diagnostic line`);
  }

  // Oversized / non-finite values are trimmed or dropped, never echoed whole.
  const trimmed = sanitizeProviderDiagnostic({ provider: 'x'.repeat(500), model: 'm', httpStatus: Number.POSITIVE_INFINITY });
  assert.equal(trimmed.provider.length, 40, 'long strings are capped');
  assert.equal('httpStatus' in trimmed, false, 'non-finite numbers are dropped');
  assert.equal(trimmed.model, 'm');
});

test('logProviderDiagnostic: ONE fixed-prefix JSON line, sanitized payload', () => {
  const original = console.error;
  const lines = [];
  console.error = (...args) => lines.push(args);
  let returned;
  try {
    returned = logProviderDiagnostic({
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      transport: 'json',
      httpStatus: 429,
      code: 'GEMINI_RATE_LIMITED',
      retryAfterSec: 47,
      apiKey: 'AIza_secret_never_log'
    });
  } finally {
    console.error = original;
  }

  assert.equal(lines.length, 1, 'exactly one log line per failure');
  assert.equal(lines[0][0], '[WHYspace provider]', 'fixed greppable prefix');
  const parsed = JSON.parse(lines[0][1]);
  assert.equal(parsed.provider, 'gemini');
  assert.equal(parsed.code, 'GEMINI_RATE_LIMITED');
  assert.equal(parsed.retryAfterSec, 47);
  assert.equal('apiKey' in parsed, false);
  assert.equal(lines[0][1].includes('AIza_secret'), false);
  assert.deepEqual(returned, parsed, 'the caller sees exactly what was logged');
});
