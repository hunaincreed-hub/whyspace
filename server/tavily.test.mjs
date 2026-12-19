// server/tavily.mjs — the Tavily search provider: the ONLY web-search
// provider WHYspace has.
//
// Everything runs against a FAKE fetch: no network, no key, one process.
// The rules pinned here are the ones a live integration cannot re-check on
// every run:
//   1. the key travels ONLY as the Authorization: Bearer header — never in
//      a URL, never in a log, never in an error message;
//   2. a MISSING key fails fast with the exact operator instruction and
//      fires NO request (keyless mode is unsupported — verified live: 401);
//   3. every upstream condition maps to its own classified code with fixed
//      copy: 401 → SEARCH_AUTH_ERROR, 403/429/plan limits → SEARCH_BLOCKED,
//      500 → SEARCH_UPSTREAM_ERROR, timeout → SEARCH_TIMEOUT, network and
//      malformed payloads → SEARCH_PROVIDER_ERROR;
//   4. retries exist ONLY for transient failures (network transport or
//      5xx), bounded at one — never on auth, rate-limit, or timeout;
//   5. results are URL-validated, de-duplicated, bounded, and tagged with
//      their supplier; no result is ever fabricated;
//   6. health is never ONLINE from key presence alone: it probes Tavily's
//      free usage endpoint (which validates the key) and remembers the most
//      recent real search outcome.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createTavilySearchProvider,
  readTavilyConfig,
  TAVILY_API_KEY_ENV,
  TAVILY_MISSING_KEY_MESSAGE,
  TAVILY_SEARCH_URL,
  TAVILY_USAGE_URL
} from './tavily.mjs';

const KEY = 'tvly-test-key-never-real';

const jsonResponse = (payload, status = 200, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  headers: { get: (name) => headers[name] ?? headers[name.toLowerCase()] ?? null },
  json: async () => payload
});

const okResults = (count = 3) => ({
  query: 'q',
  results: Array.from({ length: count }, (_, i) => ({
    title: `Result ${i}`,
    url: `https://example.org/article-${i}`,
    content: `Snippet ${i}`,
    score: 0.9 - i * 0.1
  })),
  response_time: 0.5
});

// --- configuration ----------------------------------------------------------

test('config reads only whether the key exists — the value never leaves via config consumers', () => {
  assert.equal(readTavilyConfig({}).configured, false);
  assert.equal(readTavilyConfig({ [TAVILY_API_KEY_ENV]: '   ' }).configured, false);
  assert.equal(readTavilyConfig({ [TAVILY_API_KEY_ENV]: KEY }).configured, true);
  assert.equal(readTavilyConfig({ [TAVILY_API_KEY_ENV]: KEY }).keyEnv, TAVILY_API_KEY_ENV);
});

// --- request contract -------------------------------------------------------

test('search sends a bounded query as Bearer-authenticated POST — key never in the URL', async () => {
  let captured;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async (url, options) => {
      captured = { url, options };
      return jsonResponse(okResults(2));
    }
  });

  const results = await provider.search('What are the latest developments in artificial intelligence?', { maxResults: 8 });

  assert.equal(captured.url, TAVILY_SEARCH_URL, 'official endpoint');
  assert.equal(captured.url.includes(KEY), false, 'the key is NEVER in the URL');
  assert.equal(captured.options.method, 'POST');
  assert.equal(captured.options.headers.Authorization, `Bearer ${KEY}`, 'documented header only');
  assert.equal(captured.options.headers['Content-Type'], 'application/json');

  const body = JSON.parse(captured.options.body);
  assert.equal(body.query, 'What are the latest developments in artificial intelligence?');
  assert.equal(body.max_results, 8);
  assert.equal(body.search_depth, 'basic', '1 API credit per search');

  assert.equal(results.length, 2);
  assert.equal(results[0].supplier, 'Tavily', 'every result records which engine supplied it');
  assert.equal(provider.name, 'Tavily');
  assert.equal(provider.apiKeyRequired, true);
});

test('an empty query returns [] without firing a request', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({ apiKey: KEY, fetchImpl: async () => { calls += 1; return jsonResponse(okResults()); } });
  assert.deepEqual(await provider.search('   '), []);
  assert.equal(calls, 0);
});

// --- missing credentials (keyless is unsupported) ---------------------------

test('a MISSING key fails fast with the exact instruction and fires NO request', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({ env: {}, fetchImpl: async () => { calls += 1; return jsonResponse(okResults()); } });

  await assert.rejects(provider.search('latest news'), (error) => {
    assert.equal(error.code, 'SEARCH_AUTH_ERROR');
    assert.equal(error.status, 401);
    assert.equal(error.message, TAVILY_MISSING_KEY_MESSAGE, 'the exact required instruction');
    assert.equal(error.message, 'Add TAVILY_API_KEY to your .env file and restart WHYspace.');
    return true;
  });
  assert.equal(calls, 0, 'a request that can only be rejected with 401 is never fired');

  const health = await provider.healthCheck();
  assert.equal(health.status, 'OFFLINE');
  assert.equal(health.code, 'SEARCH_AUTH_ERROR');
  assert.equal(health.error, TAVILY_MISSING_KEY_MESSAGE);
  assert.equal(health.mode, 'KEYLESS_UNAVAILABLE', 'keyless mode does not exist at Tavily');
  assert.equal(health.keyConfigured, false);
  assert.equal(calls, 0, 'health never probes without a key either');
});

// --- upstream classification ------------------------------------------------

test('HTTP 401 (rejected key) is SEARCH_AUTH_ERROR, never retried, key never echoed', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async () => { calls += 1; return jsonResponse({ detail: { error: `Unauthorized: invalid key ${KEY}` } }, 401); }
  });
  await assert.rejects(provider.search('q'), (error) => {
    assert.equal(error.code, 'SEARCH_AUTH_ERROR');
    assert.equal(error.status, 401);
    assert.match(error.message, /TAVILY_API_KEY/, 'the fix is named');
    assert.equal(error.message.includes(KEY), false, 'the key never reaches a dialog');
    assert.equal(error.message.includes('Unauthorized: invalid key'), false, 'raw upstream text never reaches a dialog');
    return true;
  });
  assert.equal(calls, 1, 'auth failures are never retried');
});

test('HTTP 403 and plan limits are SEARCH_BLOCKED with their own fixed copy', async () => {
  const forbidden = createTavilySearchProvider({ apiKey: KEY, fetchImpl: async () => jsonResponse({}, 403) });
  await assert.rejects(forbidden.search('q'), (error) => error.code === 'SEARCH_BLOCKED' && error.status === 403 && /denied/.test(error.message));

  const planLimit = createTavilySearchProvider({ apiKey: KEY, fetchImpl: async () => jsonResponse({ detail: { error: 'plan limit' } }, 432) });
  await assert.rejects(planLimit.search('q'), (error) => {
    assert.equal(error.code, 'SEARCH_BLOCKED');
    assert.match(error.message, /plan’s usage limit/);
    assert.equal(error.message.includes('plan limit'), false, 'no upstream echo');
    return true;
  });
});

test('HTTP 429 honors Retry-After in fixed copy and is never auto-retried', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async () => { calls += 1; return jsonResponse({ detail: { error: 'slow down' } }, 429, { 'Retry-After': '42' }); }
  });
  await assert.rejects(provider.search('q'), (error) => {
    assert.equal(error.code, 'SEARCH_BLOCKED');
    assert.equal(error.status, 429);
    assert.match(error.message, /rate limiting/);
    assert.match(error.message, /42 seconds/, 'the server-named delay is surfaced');
    assert.equal(error.message.includes('slow down'), false);
    return true;
  });
  assert.equal(calls, 1, 'a rate limit is never hammered with an automatic retry');
});

test('HTTP 500 is retried ONCE (transient) then classified SEARCH_UPSTREAM_ERROR — distinct from 5xx', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    retryDelayMs: 0,
    fetchImpl: async () => { calls += 1; return jsonResponse({ detail: { error: 'Internal Server Error' } }, 500); }
  });
  await assert.rejects(provider.search('q'), (error) => {
    assert.equal(error.code, 'SEARCH_UPSTREAM_ERROR', 'a 500 is its own code, not a generic failure');
    assert.equal(error.status, 502);
    assert.match(error.message, /internal server error/i);
    assert.equal(error.message.includes('Internal Server Error'), false, 'no upstream echo');
    return true;
  });
  assert.equal(calls, 2, 'exactly one bounded retry for the transient 5xx');

  let otherCalls = 0;
  const other = createTavilySearchProvider({
    apiKey: KEY,
    retryDelayMs: 0,
    fetchImpl: async () => { otherCalls += 1; return jsonResponse({}, 503); }
  });
  await assert.rejects(other.search('q'), (error) => error.code === 'SEARCH_PROVIDER_ERROR');
  assert.equal(otherCalls, 2, 'other 5xx are transient too — one bounded retry');
});

test('a timeout is SEARCH_TIMEOUT and is NEVER retried', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    timeout: 10,
    retryDelayMs: 0,
    fetchImpl: (url, options) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason));
      });
    }
  });
  await assert.rejects(provider.search('slow'), (error) => {
    assert.equal(error.code, 'SEARCH_TIMEOUT');
    assert.equal(error.status, 504);
    assert.match(error.message, /took too long/i);
    return true;
  });
  assert.equal(calls, 1, 'a second wait would double latency for the same likely outcome');
});

test('a network transport failure is retried ONCE then classified SEARCH_PROVIDER_ERROR', async () => {
  let calls = 0;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    retryDelayMs: 0,
    fetchImpl: async () => { calls += 1; throw new TypeError('fetch failed: ECONNREFUSED with secret detail'); }
  });
  await assert.rejects(provider.search('q'), (error) => {
    assert.equal(error.code, 'SEARCH_PROVIDER_ERROR');
    assert.equal(error.status, 503);
    assert.match(error.message, /couldn’t reach Tavily/);
    assert.equal(error.message.includes('secret detail'), false, 'raw transport text never reaches a dialog');
    return true;
  });
  assert.equal(calls, 2, 'exactly one bounded retry for the transport failure');
});

test('a malformed (non-JSON or result-less) payload is a classified provider error', async () => {
  const notJson = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new SyntaxError('Unexpected token <'); } })
  });
  await assert.rejects(notJson.search('q'), (error) => error.code === 'SEARCH_PROVIDER_ERROR' && /unexpected response/.test(error.message));

  const hollow = createTavilySearchProvider({ apiKey: KEY, fetchImpl: async () => jsonResponse({ nope: true }) });
  await assert.rejects(hollow.search('q'), (error) => error.code === 'SEARCH_PROVIDER_ERROR');
});

test('a cancelled request reports the cancel copy and does not retry', async () => {
  let calls = 0;
  const controller = new AbortController();
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    retryDelayMs: 0,
    fetchImpl: async (url, options) => {
      calls += 1;
      return new Promise((resolve, reject) => {
        options.signal.addEventListener('abort', () => reject(options.signal.reason));
      });
    }
  });
  const promise = provider.search('q', { signal: controller.signal });
  controller.abort();
  await assert.rejects(promise, (error) => error.message === 'The search request was cancelled.' && error.status === 499);
  assert.equal(calls, 1, 'cancellation stops the chain');
});

// --- result hygiene ---------------------------------------------------------

test('results are URL-validated, de-duplicated, bounded and normalized', async () => {
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async () => jsonResponse({
      results: [
        { title: 'Valid A', url: 'https://example.org/a', content: 'Snippet A', score: 0.9, published_date: '2026-11-01' },
        { title: 'Valid A duplicate', url: 'https://example.org/a', content: 'same URL again' },
        { title: 'JS scheme', url: 'javascript:alert(1)', content: 'evil' },
        { title: 'FTP scheme', url: 'ftp://example.org/file', content: 'bad protocol' },
        { title: 'Not a URL', url: 'definitely not a url', content: 'bad' },
        { title: '', url: 'https://example.org/empty-title', content: 'no title' },
        { title: 'No URL', content: 'no url' },
        { title: 'Valid B', url: 'http://example.org/b', content: 'Snippet B' },
        { title: 'Valid C', url: 'https://example.org/c', content: 'Snippet C' },
        { title: 'Valid D', url: 'https://example.org/d', content: 'Snippet D' },
        { title: 'Valid E', url: 'https://example.org/e', content: 'Snippet E' },
        { title: 'Valid F', url: 'https://example.org/f', content: 'Snippet F' },
        { title: 'Valid G', url: 'https://example.org/g', content: 'Snippet G' }
      ]
    })
  });

  const results = await provider.search('q', { maxResults: 20 });

  assert.equal(results.length, 7, 'the duplicate and every invalid URL are gone; nothing is fabricated');
  assert.deepEqual(results.map((entry) => entry.href), [
    'https://example.org/a', 'http://example.org/b', 'https://example.org/c',
    'https://example.org/d', 'https://example.org/e', 'https://example.org/f',
    'https://example.org/g'
  ]);
  assert.equal(results[0].body, 'Snippet A');
  assert.equal(results[0].date, '2026-11-01', 'a real published date is preserved');
  assert.equal(results[0].score, 0.9);
  assert.equal(results.every((entry) => entry.supplier === 'Tavily'), true);
  // maxResults below the cap is honored too
  const capped = await provider.search('q', { maxResults: 2 });
  assert.equal(capped.length, 2);
});

test('more valid results than the pipeline limit are hard-bounded at 8', async () => {
  const provider = createTavilySearchProvider({ apiKey: KEY, fetchImpl: async () => jsonResponse(okResults(12)) });
  const results = await provider.search('q', { maxResults: 999 });
  assert.equal(results.length, 8);
});

// --- empty results ----------------------------------------------------------

test('zero results is an empty answer, not an error — and still records success', async () => {
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async () => jsonResponse({ query: 'q', results: [] })
  });
  const results = await provider.search('q');
  assert.deepEqual(results, [], 'an empty answer is not an error — the pipeline reports SEARCH_NO_RESULTS');
  const health = await provider.healthCheck();
  assert.equal(health.status, 'ONLINE', 'the search itself succeeded (HTTP 200), even with zero results');
  assert.ok(health.lastSuccessAt, 'the successful search is recorded');
});

// --- health -----------------------------------------------------------------

test('health is ONLINE only after a real probe of the free usage endpoint — never from key presence', async () => {
  let probeCalls = 0;
  let searchCalls = 0;
  let mode = 'ok';
  let clock = 1_000;
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    healthTtlMs: 60_000,
    now: () => clock,
    fetchImpl: async (url, options) => {
      if (url === TAVILY_USAGE_URL) {
        probeCalls += 1;
        assert.equal(options.headers.Authorization, `Bearer ${KEY}`, 'the probe authenticates');
        assert.equal(url.includes(KEY), false, 'never in the URL');
        if (mode === 'ok') return jsonResponse({ credits: { remaining: 1000 } });
        if (mode === 'badkey') return jsonResponse({ detail: { error: 'Unauthorized: missing or invalid API key.' } }, 401);
        throw new TypeError('fetch failed: network down');
      }
      searchCalls += 1;
      if (mode === 'badkey') return jsonResponse({ detail: { error: 'Unauthorized: missing or invalid API key.' } }, 401);
      return jsonResponse(okResults(1));
    }
  });

  // No search yet: probe answers → ONLINE with mode + key state, no lastSuccessAt.
  const fresh = await provider.healthCheck();
  assert.equal(fresh.status, 'ONLINE');
  assert.equal(fresh.mode, 'AUTHENTICATED');
  assert.equal(fresh.keyConfigured, true);
  assert.equal(fresh.keyEnv, TAVILY_API_KEY_ENV);
  assert.equal(fresh.provider, 'Tavily');
  assert.equal('lastSuccessAt' in fresh, false, 'no success has happened yet — nothing is claimed');

  // Within the TTL the probe is cached.
  clock += 1_000;
  await provider.healthCheck();
  assert.equal(probeCalls, 1, 'cached inside the TTL');

  // A real successful search records lastSuccessAt and clears any failure.
  await provider.search('q');
  assert.equal(searchCalls, 1);
  const afterSearch = await provider.healthCheck();
  assert.ok(afterSearch.lastSuccessAt, 'the last successful search is reported');
  assert.equal('lastSearchFailure' in afterSearch, false);

  // A failing search is remembered and shown as useful error information.
  mode = 'badkey';
  clock += 120_000; // past the TTL → re-probe
  await assert.rejects(provider.search('q'), (error) => error.code === 'SEARCH_AUTH_ERROR');
  const afterFailure = await provider.healthCheck();
  assert.equal(afterFailure.status, 'OFFLINE', 'a rejected key is never ONLINE');
  assert.equal(afterFailure.code, 'SEARCH_AUTH_ERROR');
  assert.ok(afterFailure.lastSearchFailure, 'the most recent failed search is surfaced');
  assert.equal(afterFailure.lastSearchFailure.code, 'SEARCH_AUTH_ERROR');
  assert.ok(afterFailure.lastSuccessAt, 'the earlier success is still remembered');

  // Probe network failure → OFFLINE with classified copy.
  mode = 'offline';
  clock += 120_000;
  const offline = await provider.healthCheck();
  assert.equal(offline.status, 'OFFLINE');
  assert.equal(offline.code, 'SEARCH_PROVIDER_ERROR');
  assert.match(offline.error, /couldn’t reach Tavily/);
});

test('a rejected key on the PROBE (not yet on a search) is reported honestly', async () => {
  const provider = createTavilySearchProvider({
    apiKey: KEY,
    fetchImpl: async (url) => (url === TAVILY_USAGE_URL
      ? jsonResponse({ detail: { error: 'Unauthorized: missing or invalid API key.' } }, 401)
      : jsonResponse(okResults()))
  });
  const health = await provider.healthCheck();
  assert.equal(health.status, 'OFFLINE');
  assert.equal(health.code, 'SEARCH_AUTH_ERROR');
  assert.match(health.error, /rejected the API key/);
  assert.match(health.error, /TAVILY_API_KEY/, 'the fix is named');
  assert.equal(health.mode, 'AUTHENTICATED', 'a key IS configured — it is just not accepted');
});
