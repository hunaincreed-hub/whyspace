// Tavily search provider for WHYspace — the ONLY web-search provider.
//
// Tavily is a commercial Search API built for LLM applications. WHYspace
// talks to it over its official HTTP endpoint:
//   POST https://api.tavily.com/search
//   Authorization: Bearer <TAVILY_API_KEY>
// (see https://docs.tavily.com/ — the OpenAPI spec lists `bearerAuth` as the
// only security scheme for /search).
//
// Keyless mode: NOT available. This was verified with a real request against
// the live API (no key, no auth header) — Tavily answers
// HTTP 401 `Unauthorized: missing or invalid API key.` Therefore a free API
// key is REQUIRED, and the missing-key path fails fast with the exact
// instruction below instead of firing a request that cannot succeed. There is
// no fallback to any other search provider, ever.
//
// Configuration rules:
//   * The key comes ONLY from TAVILY_API_KEY (via readTavilyConfig). It is
//     sent ONLY as the documented `Authorization: Bearer` request header —
//     never in a URL, never in a log line, never in an error message, never
//     in a response body. Only the boolean `configured` may leave the process
//     through configuration exports used by the UI.
//   * Failures map to fixed, classified copy with distinct codes:
//     SEARCH_AUTH_ERROR (missing/invalid key), SEARCH_BLOCKED (403/429/plan
//     limits), SEARCH_UPSTREAM_ERROR (HTTP 500), SEARCH_TIMEOUT, and
//     SEARCH_PROVIDER_ERROR (network / malformed payload / other 5xx).
//     Raw upstream text is never echoed to the browser.
//   * Retries: bounded (at most one) and ONLY for transient conditions —
//     transport-level network failures and HTTP 5xx. Never on 401/403/429/
//     other 4xx, and never on a timeout (a second wait would double the
//     user's latency for the same likely outcome).
//
// Health: never claims ONLINE because a key merely exists. It probes the
// FREE `GET https://api.vily.com/usage`-style endpoint (official Usage
// endpoint: `GET https://api.tavily.com/usage`, which validates both
// connectivity and key validity without spending search credits), caches the
// answer briefly, and always reports the remembered outcome of the most
// recent real search.
import { SearchProviderError } from './research.mjs';

export const TAVILY_API_KEY_ENV = 'TAVILY_API_KEY';
export const TAVILY_SEARCH_URL = 'https://api.tavily.com/search';
export const TAVILY_USAGE_URL = 'https://api.tavily.com/usage';
// The exact instruction the operator must see when authentication is missing.
export const TAVILY_MISSING_KEY_MESSAGE = 'Add TAVILY_API_KEY to your .env file and restart WHYspace.';
const KEY_REJECTED_MESSAGE = 'Tavily rejected the API key. Check its value in .env (TAVILY_API_KEY) at https://app.tavily.com/, then restart WHYspace.';

// Configuration, read once from the existing dotenv mechanism.
export const readTavilyConfig = (env = process.env) => {
  const key = String(env[TAVILY_API_KEY_ENV] || '').trim();
  return {
    key,
    configured: key.length > 0,
    keyEnv: TAVILY_API_KEY_ENV
  };
};

const parseRetryAfterSeconds = (response) => {
  const raw = typeof response?.headers?.get === 'function' ? response.headers.get('Retry-After') : null;
  const seconds = Number.parseInt(String(raw ?? ''), 10);
  return Number.isFinite(seconds) && seconds >= 0 ? seconds : null;
};

// Upstream status → fixed, classified SearchProviderError. No upstream text
// ever leaves this function.
const statusToError = (status, retryAfterSeconds) => {
  if (status === 401) {
    return new SearchProviderError('SEARCH_AUTH_ERROR', `Tavily rejected the API key. ${TAVILY_MISSING_KEY_MESSAGE}`, 401);
  }
  if (status === 403) {
    return new SearchProviderError('SEARCH_BLOCKED', 'Tavily denied this search request. Check your Tavily account status, then try again.', 403);
  }
  if (status === 429) {
    const delay = Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 1
      ? `Try again in ${retryAfterSeconds} second${retryAfterSeconds === 1 ? '' : 's'}.`
      : 'Try again in a moment.';
    return new SearchProviderError('SEARCH_BLOCKED', `Tavily is rate limiting requests right now. ${delay}`, 429);
  }
  if (status === 432 || status === 433) {
    return new SearchProviderError('SEARCH_BLOCKED', 'This request exceeded your Tavily plan’s usage limit. Check your plan at https://app.tavily.com/, then try again.', 503);
  }
  if (status === 434) {
    return new SearchProviderError('SEARCH_BLOCKED', 'Tavily has no spare capacity for live fetching right now. Try again in a moment.', 503);
  }
  if (status === 500) {
    return new SearchProviderError('SEARCH_UPSTREAM_ERROR', 'Tavily hit an internal server error while searching. This is on Tavily’s side — try again in a moment.', 502);
  }
  if (status >= 500) {
    return new SearchProviderError('SEARCH_PROVIDER_ERROR', 'Tavily is temporarily unreachable. Try again in a moment.', 502);
  }
  return new SearchProviderError('SEARCH_PROVIDER_ERROR', 'Tavily could not accept this search request. Try again in a moment.', 502);
};

const cancelError = () => new SearchProviderError('SEARCH_PROVIDER_ERROR', 'The search request was cancelled.', 499);
const timeoutError = () => new SearchProviderError('SEARCH_TIMEOUT', 'Tavily took too long to respond. Try again, or shorten your query.', 504);
const networkError = () => {
  const error = new SearchProviderError('SEARCH_PROVIDER_ERROR', 'WHYspace couldn’t reach Tavily. Check your internet connection, then try again.', 503);
  error.transient = true; // transport failure: exactly one bounded retry
  return error;
};

// Map one Tavily result onto the research pipeline's result shape. Only
// http(s) URLs with a title survive; content/score/published_date are copied
// when present. Tavily does not name a publisher per result, so the pipeline
// derives it from the domain as it always has.
const toResult = (entry) => {
  if (!entry || typeof entry !== 'object') return null;
  const title = typeof entry.title === 'string' ? entry.title.trim() : '';
  const href = typeof entry.url === 'string' ? entry.url.trim() : '';
  if (!title || !href) return null;
  try {
    const parsed = new URL(href);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  } catch {
    return null;
  }
  const content = typeof entry.content === 'string' ? entry.content : '';
  const published = typeof entry.published_date === 'string' ? entry.published_date : '';
  return {
    title,
    href,
    body: content,
    ...(published ? { date: published } : {}),
    ...(Number.isFinite(entry.score) ? { score: entry.score } : {})
  };
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) { reject(cancelError()); return; }
  const onAbort = () => { clearTimeout(timer); reject(cancelError()); };
  const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
  signal?.addEventListener('abort', onAbort, { once: true });
});

export const createTavilySearchProvider = ({
  apiKey = null,
  env = process.env,
  timeout = 15_000,
  probeTimeout = 8_000,
  fetchImpl = null,
  now = Date.now,
  healthTtlMs = 60_000,
  maxTransientRetries = 1,
  retryDelayMs = 300
} = {}) => {
  const key = String(apiKey ?? env[TAVILY_API_KEY_ENV] ?? '').trim();
  const keyConfigured = key.length > 0;
  const doFetch = fetchImpl || globalThis.fetch;

  let lastSuccessAt = null;
  let lastFailure = null; // { code, error, at } — the most recent REAL search
  let healthCache = null;

  // One HTTP attempt with a portable combined timeout + caller cancellation
  // (no AbortSignal.any — Node 18+ target). Returns the raw response or
  // throws a classified error (.transient marks the one retryable class).
  const fetchOnce = async (url, { method, body, signal, timeoutMs }) => {
    const controller = new AbortController();
    const timedOut = { name: 'TimeoutError' };
    const timeoutId = setTimeout(() => controller.abort(timedOut), timeoutMs);
    const abortFromCaller = () => controller.abort();
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    try {
      return await doFetch(url, {
        method,
        headers: {
          Accept: 'application/json',
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
          // The key travels ONLY in this documented header — never the URL.
          Authorization: `Bearer ${key}`
        },
        ...(body === undefined ? {} : { body }),
        signal: controller.signal
      });
    } catch (error) {
      if (signal?.aborted) throw cancelError();
      if (controller.signal.reason === timedOut || error?.name === 'TimeoutError') throw timeoutError();
      throw networkError();
    } finally {
      clearTimeout(timeoutId);
      signal?.removeEventListener('abort', abortFromCaller);
    }
  };

  // A search request: bounded retries for TRANSIENT failures only (network
  // transport failure or HTTP 5xx — at most maxTransientRetries extra
  // attempts, each after a short delay). Auth, rate-limit, plan-limit and
  // timeout failures are never retried here.
  const searchRequest = async (payload, signal) => {
    let response = null;
    for (let attempt = 0; ; attempt += 1) {
      if (signal?.aborted) throw cancelError();
      try {
        response = await fetchOnce(TAVILY_SEARCH_URL, {
          method: 'POST',
          body: JSON.stringify(payload),
          signal,
          timeoutMs: timeout
        });
      } catch (error) {
        if (error?.transient && attempt < maxTransientRetries) {
          await sleep(retryDelayMs, signal);
          continue;
        }
        throw error;
      }
      if (response.status >= 500 && response.status < 600 && attempt < maxTransientRetries) {
        await sleep(retryDelayMs, signal);
        continue;
      }
      break;
    }
    if (!response.ok) throw statusToError(response.status, parseRetryAfterSeconds(response));
    return response;
  };

  const rememberFailure = (error) => {
    lastFailure = {
      code: typeof error?.code === 'string' ? error.code : 'SEARCH_PROVIDER_ERROR',
      error: typeof error?.message === 'string' ? error.message : 'Web search failed.',
      at: new Date(now()).toISOString()
    };
  };

  const healthBase = () => ({
    provider: 'Tavily',
    mode: keyConfigured ? 'AUTHENTICATED' : 'KEYLESS_UNAVAILABLE',
    keyConfigured,
    keyEnv: TAVILY_API_KEY_ENV,
    ...(lastSuccessAt ? { lastSuccessAt } : {}),
    ...(lastFailure ? { lastSearchFailure: { code: lastFailure.code, error: lastFailure.error, at: lastFailure.at } } : {})
  });

  return {
    name: 'Tavily',
    // Tavily requires a key (keyless requests are rejected with 401 —
    // verified against the live API), so authentication is required.
    authenticationRequired: true,
    paymentRequired: false,
    apiKeyRequired: true,
    keyConfigured,
    keyEnv: TAVILY_API_KEY_ENV,

    async search(query, { signal, maxResults = 8 } = {}) {
      // Missing credentials fail FAST with the exact instruction — no
      // request is fired that is guaranteed to be rejected with 401.
      if (!keyConfigured) {
        const error = new SearchProviderError('SEARCH_AUTH_ERROR', TAVILY_MISSING_KEY_MESSAGE, 401);
        rememberFailure(error);
        throw error;
      }
      const text = String(query ?? '').trim().slice(0, 400);
      if (!text) return [];

      const boundedMaxResults = Math.min(8, Math.max(1, Math.floor(Number(maxResults) || 8)));
      const payload = {
        query: text,
        max_results: boundedMaxResults,
        // basic = 1 API credit per search; enough relevance for citations.
        search_depth: 'basic'
      };

      try {
        const response = await searchRequest(payload, signal);
        let parsed = null;
        try {
          parsed = await response.json();
        } catch {
          parsed = null;
        }
        if (!parsed || !Array.isArray(parsed.results)) {
          throw new SearchProviderError('SEARCH_PROVIDER_ERROR', 'Tavily returned an unexpected response. Try again in a moment.', 502);
        }
        // Validate every URL, then drop duplicates — one URL, one source.
        const seen = new Set();
        const results = [];
        for (const entry of parsed.results) {
          const result = toResult(entry);
          if (!result || seen.has(result.href)) continue;
          seen.add(result.href);
          results.push({ ...result, supplier: 'Tavily' });
          if (results.length >= boundedMaxResults) break;
        }
        lastSuccessAt = new Date(now()).toISOString();
        lastFailure = null;
        return results;
      } catch (error) {
        rememberFailure(error);
        throw error;
      }
    },

    // Honest health: OFFLINE without a key (with the exact instruction),
    // otherwise a cached probe of Tavily's FREE usage endpoint — which
    // validates connectivity AND key validity without spending search
    // credits — plus the remembered outcome of the most recent real search.
    // Never ONLINE from key presence alone.
    async healthCheck({ signal } = {}) {
      if (!keyConfigured) {
        return {
          ...healthBase(),
          status: 'OFFLINE',
          code: 'SEARCH_AUTH_ERROR',
          error: TAVILY_MISSING_KEY_MESSAGE
        };
      }

      const cached = healthCache && now() - healthCache.at < healthTtlMs ? healthCache.value : null;
      if (cached) return { ...cached, ...healthBase() };

      let value;
      try {
        const response = await fetchOnce(TAVILY_USAGE_URL, { method: 'GET', signal, timeoutMs: probeTimeout });
        if (response.ok) {
          value = { ...healthBase(), status: 'ONLINE' };
        } else if (response.status === 401) {
          value = { ...healthBase(), status: 'OFFLINE', code: 'SEARCH_AUTH_ERROR', error: KEY_REJECTED_MESSAGE };
        } else if (response.status === 429) {
          value = { ...healthBase(), status: 'OFFLINE', code: 'SEARCH_BLOCKED', error: 'Tavily is rate limiting requests right now. Try again in a moment.' };
        } else {
          value = { ...healthBase(), status: 'OFFLINE', code: 'SEARCH_PROVIDER_ERROR', error: 'Tavily could not confirm connectivity right now. Try again in a moment.' };
        }
      } catch (error) {
        value = {
          ...healthBase(),
          status: 'OFFLINE',
          code: error instanceof SearchProviderError ? error.code : 'SEARCH_PROVIDER_ERROR',
          error: error instanceof SearchProviderError ? error.message : 'WHYspace couldn’t reach Tavily.'
        };
      }
      healthCache = { at: now(), value };
      return value;
    }
  };
};
