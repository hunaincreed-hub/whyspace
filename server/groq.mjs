// Groq provider for WHYspace — configuration, model discovery, health, and
// error classification against Groq's official API
// (https://console.groq.com/docs/overview).
//
// Groq speaks the OpenAI-compatible protocol, so REAL text generation (chat
// completions + streaming) runs through the same OpenAI SDK client shape the
// other OpenAI-compatible providers use — constructed HERE with the key read
// exclusively from GROQ_API_KEY and the explicit Groq baseURL, so the SDK can
// never fall back to any other environment key. This module owns everything
// Groq-specific:
//   * readGroqConfig      — key stays server-side; only `configured` escapes
//   * createGroqModelLister  — official GET /openai/v1/models (free endpoint)
//   * createGroqHealthChecker — cached probe for the settings status line
//   * toGroqProviderError — fixed, safe copy for 401/429/404/400/5xx/network/
//                            timeout, distinguishing a temporary rate limit
//                            from an EXHAUSTED FREE QUOTA when the API says
//                            which one it is (no retries on any of them)
//
// The key is only ever sent as `Authorization: Bearer` to api.groq.com and
// never appears in a URL, log, error message, or response body.
import OpenAI from 'openai';
import { AIProviderError, parseRetryAfterFromMessage, parseRetryAfterSeconds, readHeaderValue } from './aiProvider.mjs';

export const GROQ_BASE_URL = 'https://api.groq.com/openai/v1';
export const GROQ_MODELS_URL = `${GROQ_BASE_URL}/models`;
export const GROQ_API_KEY_ENV = 'GROQ_API_KEY';
// Default model: an ACTIVE production chat model on the account's free plan
// (verified against the live /openai/v1/models response at integration time).
export const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-20b';

export const readGroqConfig = (env = process.env) => {
  const key = String(env[GROQ_API_KEY_ENV] || '').trim();
  return {
    key,
    configured: key.length > 0,
    model: String(env.GROQ_MODEL || '').trim() || DEFAULT_GROQ_MODEL,
    baseURL: GROQ_BASE_URL,
    keyEnv: GROQ_API_KEY_ENV
  };
};

// The SDK client is built ONLY when a key exists, with the key passed
// EXPLICITLY so the OpenAI SDK's own env fallback (OPENAI_API_KEY) can never
// engage. maxRetries: 0 — WHYspace never auto-retries provider failures.
export const createGroqClient = (config, { timeout = 120_000 } = {}) =>
  config.configured
    ? new OpenAI({ apiKey: config.key, baseURL: config.baseURL, timeout, maxRetries: 0 })
    : null;

// --- Model discovery --------------------------------------------------------
// GET /openai/v1/models with `Authorization: Bearer`. The response lists
// EVERY model on the account, including non-chat ones, so we keep only models
// that take TEXT in and produce TEXT out and are active — whisper (audio →
// transcription) and the Orpheus TTS models (text → speech) are dropped by
// that rule, and the prompt-guard classifiers are dropped explicitly: they
// accept text but are guardrail classifiers, not chat models.
export const isChatModel = (model) => {
  if (!model || typeof model !== 'object') return false;
  if (model.active === false) return false;
  const id = String(model.id || '');
  if (!id) return false;
  const input = Array.isArray(model.input_modalities) ? model.input_modalities : null;
  const output = Array.isArray(model.output_modalities) ? model.output_modalities : null;
  if (input && !input.includes('text')) return false;
  if (output && !output.includes('text')) return false;
  if (/prompt-guard/i.test(id)) return false;
  return true;
};

const toGroqModelEntry = (model) => {
  const name = String(model.id || '').trim();
  if (!name) return null;
  const features = Array.isArray(model.supported_features) ? model.supported_features.map(String).filter(Boolean).slice(0, 8) : [];
  const contextWindow = Number(model.context_window);
  return {
    name,
    size: null,
    modifiedAt: null,
    parameterSize: Number.isFinite(contextWindow) && contextWindow > 0 ? `${contextWindow} ctx` : null,
    quantization: null,
    capabilities: features
  };
};

const sortModels = (models) => [...models].sort((a, b) => a.name.localeCompare(b.name));

// Cached discovery for the settings picker + health probe. Keyed by the key
// ALONE; failures expire sooner; NO retry on 401/429 (credentials and quota
// must never be hammered), one bounded retry on transport failure only.
export const createGroqModelLister = ({
  ttlMs = 30_000,
  failureTtlMs = 10_000,
  timeoutMs = 8000,
  fetchImpl = null,
  now = Date.now
} = {}) => {
  let cached = null;

  return async (config, { refresh = false } = {}) => {
    const base = { keyConfigured: Boolean(config.configured), keyEnv: GROQ_API_KEY_ENV };

    if (!config.configured) {
      return {
        ...base,
        status: 'OFFLINE',
        code: 'AI_PROVIDER_NOT_CONFIGURED',
        message: `Add ${GROQ_API_KEY_ENV} to .env to use Groq.`,
        models: [],
        count: 0,
        modelsParsed: false
      };
    }

    const fingerprint = String(config.key);
    if (!refresh && cached && cached.fingerprint === fingerprint && now() - cached.at < (cached.ok ? ttlMs : failureTtlMs)) {
      return cached.payload;
    }

    const doFetch = fetchImpl || globalThis.fetch;
    const probe = () => doFetch(GROQ_MODELS_URL, {
      method: 'GET',
      headers: { Authorization: `Bearer ${config.key}` },
      signal: AbortSignal.timeout(timeoutMs)
    });

    let response = null;
    let networkFailure = false;
    try {
      response = await probe();
    } catch {
      try {
        response = await probe();
      } catch {
        networkFailure = true;
      }
    }

    const offline = (code, message) => ({ ...base, status: 'OFFLINE', code, message, models: [], count: 0, modelsParsed: false });
    let payload;
    let ok = false;

    if (networkFailure) {
      payload = offline('GROQ_OFFLINE', 'WHYspace couldn’t reach Groq. Check your internet connection.');
    } else if (response.ok) {
      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      const all = Array.isArray(parsed?.data) ? parsed.data : [];
      const models = sortModels(all.filter(isChatModel).map(toGroqModelEntry).filter(Boolean));
      payload = { ...base, status: 'ONLINE', models, count: models.length, modelsParsed: Array.isArray(parsed?.data) };
      ok = true;
    } else if (response.status === 401 || response.status === 403) {
      payload = offline('GROQ_UNAUTHORIZED', `Groq rejected the API key. Check ${GROQ_API_KEY_ENV} in .env.`);
    } else if (response.status === 429) {
      payload = offline('GROQ_RATE_LIMITED', 'Groq is limiting requests right now. Try again in a moment.');
    } else {
      payload = offline('GROQ_UNAVAILABLE', 'Groq is temporarily unreachable. Try again in a moment.');
    }

    cached = { at: now(), fingerprint, payload, ok };
    return payload;
  };
};

// Cached health probe on top of the lister: reachability + whether the
// SELECTED model is in the account's chat-model listing. Listing is not
// permission — plan restrictions only prove themselves on a real request,
// which is exactly what toGroqProviderError classifies.
export const createGroqHealthChecker = ({ lister = null, ...opts } = {}) => {
  const catalog = lister || createGroqModelLister(opts);

  return async (config, { model = config.model } = {}) => {
    const base = {
      provider: 'Groq',
      model,
      keyConfigured: Boolean(config.configured),
      keyEnv: GROQ_API_KEY_ENV
    };

    const listing = await catalog(config);
    if (listing.status !== 'ONLINE') {
      return {
        ...base,
        status: 'OFFLINE',
        ...(listing.code ? { code: listing.code } : {}),
        ...(listing.message ? { message: listing.message } : {})
      };
    }

    let modelAvailable = null;
    if (listing.modelsParsed) {
      const wanted = String(model);
      modelAvailable = listing.models.some((entry) => entry.name === wanted);
    }
    return { ...base, status: 'ONLINE', ...(modelAvailable === null ? {} : { modelAvailable }) };
  };
};

// --- Error mapping ----------------------------------------------------------
// Fixed copy only; raw upstream text (and anything embedded in it) never
// reaches a dialog. OpenAI-SDK-shaped errors arrive as {status, code,
// error:{message, type, code}}; both that shape and a plain fetch-style error
// are classified the same way.
export const toGroqProviderError = (error) => {
  if (error instanceof AIProviderError) return error;

  const name = String(error?.name || '');
  const status = Number(error?.status ?? error?.response?.status ?? error?.statusCode) || null;
  const message = String(error?.message || '');
  // BOTH fields matter: Groq's quota signal lives in `error.code`
  // (insufficient_quota) while `error.type` carries a coarser family
  // ('tokens') — using only one of them would mask the quota classification.
  const upstreamType = [error?.error?.type, error?.error?.code].filter(Boolean).join(' ');
  const combined = `${message} ${upstreamType}`;

  // Sanitized identity/timing from the SDK error (whitelisted scalars only —
  // providerDiagnostics.mjs re-checks before anything is logged): Groq
  // attaches retry-after (on 429) plus x-ratelimit-* counters to EVERY
  // response, and the SDK exposes them on error.headers. Only the NAMED
  // headers below are read — never the bag. The delay Groq spells out in
  // prose ("Please try again in 19.41s") is the fallback when no header
  // arrived (e.g. a message-only payload).
  const header = (headerName) => readHeaderValue(error?.headers, headerName);
  const numericHeader = (headerName) => {
    const raw = header(headerName);
    if (raw === null) return null;
    const value = Number(raw);
    return Number.isFinite(value) ? value : null;
  };
  const retryAfterSec = parseRetryAfterSeconds(header('retry-after')) ?? parseRetryAfterFromMessage(message);
  const requestId = error?.request_id || header('x-request-id') || null;
  const remainingRequests = numericHeader('x-ratelimit-remaining-requests');
  const remainingTokens = numericHeader('x-ratelimit-remaining-tokens');
  const resetRequests = numericHeader('x-ratelimit-reset-requests');
  const resetTokens = numericHeader('x-ratelimit-reset-tokens');
  const meta = {
    ...(status ? { httpStatus: status } : {}),
    ...(upstreamType ? { upstreamType } : {}),
    ...(error?.error?.code ? { upstreamCode: String(error.error.code) } : {}),
    ...(Number.isFinite(retryAfterSec) && retryAfterSec >= 1 ? { retryAfterSec } : {}),
    ...(requestId ? { requestId: String(requestId) } : {}),
    ...(remainingRequests !== null ? { remainingRequests } : {}),
    ...(remainingTokens !== null ? { remainingTokens } : {}),
    ...(resetRequests !== null ? { resetRequests } : {}),
    ...(resetTokens !== null ? { resetTokens } : {})
  };
  const fail = (code, text, failStatus, extra = {}) => new AIProviderError(code, text, failStatus, { ...meta, ...extra });

  if (name === 'AbortError' || (!status && /\btimed? out\b|timeout/i.test(message))) {
    return fail('GROQ_TIMEOUT', 'Groq took too long to respond. Try again, or shorten your prompt.', 504);
  }
  if (!status && /fetch failed|network|socket hang up|certificate|getaddrinfo|connection error/i.test(message)) {
    return fail('GROQ_OFFLINE', 'WHYspace couldn’t reach Groq. Check your internet connection, then try again.', 503);
  }

  if (status === 429 || /insufficient_quota/i.test(combined)) {
    // FOUR failures share this branch — never one copy for all of them:
    //   * plan quota (code insufficient_quota)  → used up, not retryable;
    //   * per-DAY counter (…per day (RPD)/(TPD)) → used up until reset;
    //   * per-MINUTE counter (…per minute (TPM)/(RPM)) → wait, retryable;
    //   * no axis at all                        → conservative minute wait.
    // Groq reuses `rate_limit_exceeded` for BOTH minute and day counters,
    // so the message wording decides — day FIRST, or a daily limit would
    // inherit the "wait a moment" minute copy.
    //
    // This branch runs BEFORE billing/auth on purpose: a 429 is BY
    // DEFINITION a rate or quota condition — observed live, Groq's 429 text
    // can mention plan/billing wording, and that must never reclassify a
    // rate limit as a billing failure (or arm the retry gate as one).
    const axis = `${message} ${combined}`;
    const isDay = /per[\s_-]*day|\bRPD\b|\bTPD\b/i.test(axis);
    const isMinute = /per[\s_-]*minute|\bRPM\b|\bTPM\b|rate limit|too many requests/i.test(axis);
    if (/insufficient_quota/i.test(combined) && !isDay) {
      return fail(
        'GROQ_QUOTA_EXHAUSTED',
        'Your Groq free-plan quota for this window is used up. It resets soon — try again then, or choose another model in Settings → AI model.',
        429,
        { limitType: 'PLAN' }
      );
    }
    if (isDay) {
      return fail(
        'GROQ_DAILY_QUOTA_EXHAUSTED',
        'Your Groq daily quota is used up. It resets later today — try again then, or choose another model in Settings → AI model.',
        429,
        { limitType: 'DAY' }
      );
    }
    const limitKind = /token/i.test(message) ? 'TPM' : 'RPM';
    return fail('GROQ_RATE_LIMITED', 'Groq is limiting requests right now. Wait a moment, then try again.', 429, { limitType: 'MINUTE', limitKind });
  }

  // Billing/account restrictions are NOT key failures and NOT a rate limit:
  // the fix is the Groq account behind this key — never a wait, never a
  // key change. HTTP 402 is billing outright; billing WORDING only
  // reclassifies a credential-status answer (401/403/no status, the same
  // class Gemini handles) — never a 429, which this branch can no longer
  // reach anyway.
  if (status === 402 || (/billing|payment required|insufficient_balance/i.test(combined) && (status === 401 || status === 403 || !status))) {
    return fail('GROQ_BILLING_REQUIRED', 'Groq didn’t allow this request on the current plan. Check the Groq account for this key, then try again.', 402, { limitKind: 'BILLING' });
  }

  if (status === 401 || status === 403 || /invalid_api_key|authentication/i.test(combined)) {
    return fail('GROQ_UNAUTHORIZED', `Groq rejected the API key. Check ${GROQ_API_KEY_ENV} in .env, then restart WHYspace.`, 401);
  }

  // Oversized request: Groq answers 413 when one request exceeds the model's
  // per-minute token limit ("Request too large … Limit 8000, Requested
  // 8039"). The fix is a shorter conversation — never a wait and never a
  // retry loop, so it gets its own non-retryable code instead of falling
  // through to "temporary problem".
  if (status === 413 || /request too large|payload too large/i.test(message)) {
    return fail('GROQ_REQUEST_TOO_LARGE', 'Groq says this request is too large for the model’s current token limit. Shorten the conversation or start a new one, then try again.', 413, { limitType: 'MINUTE', limitKind: 'TPM' });
  }

  if (status === 404 || /model_not_found|does not exist|decommissioned/i.test(combined)) {
    return fail('GROQ_MODEL_NOT_FOUND', 'Groq doesn’t offer the selected model. Choose another model in Settings → AI model.', 404);
  }

  if (status === 400 || status === 422 || /invalid_request/i.test(combined)) {
    return fail('GROQ_REQUEST_REJECTED', 'Groq could not accept this request. Adjust your prompt, then try again.', 400);
  }

  if (status && status >= 500 && status < 600) {
    return fail('GROQ_UNAVAILABLE', 'Groq had a temporary problem. Try again in a moment.', 502);
  }

  return fail('GROQ_UNAVAILABLE', 'Groq had a temporary problem. Try again in a moment.', 502);
};
