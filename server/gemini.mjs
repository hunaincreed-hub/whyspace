// Google Gemini provider for WHYspace — configuration, model discovery,
// health, and REAL text generation (streaming + non-streaming) against
// Google's official Gemini API (https://ai.google.dev/gemini-api/docs).
//
// Security rules honored here:
//   * The key is read ONLY from GEMINI_API_KEY (via readGeminiConfig) and is
//     sent ONLY in the documented `x-goog-api-key` REQUEST HEADER to
//     https://generativelanguage.googleapis.com — never in a URL, never in a
//     log line, never in an error message, and never in a response body.
//     Only the boolean `configured` may leave the process.
//   * Failures are mapped to fixed, safe, user-facing copy with classified
//     codes (invalid key / paid-only model / rate limit / free-quota
//     exhausted / bad model / network / timeout). Raw upstream text is never
//     echoed to the browser, so a key embedded in an upstream message could
//     not leak even if Google ever returned one.
//   * No retries on 401/403/429/4xx: quota and credential failures must not
//     be hammered. One bounded retry exists ONLY for a transport failure on
//     the (free) model listing.
//
// The module is I/O-free at construction (fetchImpl injectable) so
// `node --test` can cover every rule. Generation mirrors the Ollama provider
// interface consumed by /api/generate: `generate(messages, {signal, model})`
// and `generateStream(messages, {signal, model, onChunk})` where the stream
// yields text chunks and exposes `finalPayload = {text, model, provider}`.
import { AIProviderError, parseRetryAfterFromMessage, parseRetryAfterSeconds, readHeaderValue } from './aiProvider.mjs';

export const GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com';
export const GEMINI_MODELS_URL = `${GEMINI_BASE_URL}/v1beta/models`;
export const GEMINI_API_KEY_ENV = 'GEMINI_API_KEY';
// Default model: a CURRENT stable text model recommended by Google for new
// projects (docs: "For new projects, use our latest models: 3.5 Flash-Lite
// or 3.8 Flash"). Preview models are excluded from the picker entirely
// because Google states preview models "typically will have billing
// enabled" — this deployment must stay on the free usage tier.
export const DEFAULT_GEMINI_MODEL = 'gemini-3.5-flash-lite';

// --- Verified model availability (static snapshot, NO runtime probing) -----
// Google's /models listing only proves a model is PUBLISHED — it does NOT
// prove generateContent works for this account. The 2.5 series is listed
// yet answers HTTP 404, and other models answer 429 (quota), 503/500
// (provider-side trouble) or time out. This map is the single source of
// truth for availability so that NOTHING probes at startup or per request:
// no quota is consumed, and the "cache" cannot be staler than this file
// (it only changes after a deliberate re-verification).
//
// Statuses:
//   WORKING                 – verified generating (HTTP 200) on the snapshot date
//   QUOTA_EXHAUSTED         – free-tier quota used up (429 RESOURCE_EXHAUSTED)
//   TEMPORARILY_UNAVAILABLE – provider-side trouble for this model
//                             (503 UNAVAILABLE / 500 INTERNAL / timeout)
//   UNSUPPORTED             – published by Google but answers 404 NOT_FOUND
//
// TEMPORARY conditions are NOT deletions: quota, 503, 500 and timeout
// models STAY in the listing (they may recover) and are only annotated.
// Only UNSUPPORTED models are filtered out of the picker, because a
// confirmed-404 model can never become usable without Google changing it.
//
// Snapshot taken 2026-11-13 by probing each model Google listed for this
// key with one minimal request (failures consume no quota).
export const GEMINI_MODEL_STATUS = Object.freeze({
  // Verified working (HTTP 200)
  'gemini-3.5-flash-lite': 'WORKING',
  'gemini-3.1-flash-lite': 'WORKING',
  'gemini-3.6-flash': 'WORKING',
  'gemini-flash-lite-latest': 'WORKING',
  'gemma-4-31b-it': 'WORKING',
  // Free-tier quota used up (429 RESOURCE_EXHAUSTED)
  'gemini-4-argon': 'QUOTA_EXHAUSTED',
  'gemini-4-carbon': 'QUOTA_EXHAUSTED',
  'gemini-pro-latest': 'QUOTA_EXHAUSTED',
  // Temporary provider-side trouble (503 / 500 / timeout) — kept listed
  'gemini-3.7-flash': 'TEMPORARILY_UNAVAILABLE',
  'gemini-3.8-flash': 'TEMPORARILY_UNAVAILABLE',
  'gemini-4-hydrogen': 'TEMPORARILY_UNAVAILABLE',
  'gemini-flash-latest': 'TEMPORARILY_UNAVAILABLE',
  'gemma-4-26b-a4b-it': 'TEMPORARILY_UNAVAILABLE',
  'gemini-3.5-flash': 'TEMPORARILY_UNAVAILABLE',
  // Stale listing entries: published but generateContent answers 404
  'gemini-2.5-flash': 'UNSUPPORTED',
  'gemini-2.5-flash-lite': 'UNSUPPORTED',
  'gemini-2.5-pro': 'UNSUPPORTED'
});

// The snapshot's status for a model name, or null when this deployment has
// no verified evidence either way (never guess a status).
export const geminiModelStatus = (name) => GEMINI_MODEL_STATUS[String(name ?? '').trim()] || null;

// Configuration, read once from the existing dotenv mechanism.
export const readGeminiConfig = (env = process.env) => {
  const key = String(env[GEMINI_API_KEY_ENV] || '').trim();
  return {
    key,
    configured: key.length > 0,
    model: String(env.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL,
    baseURL: GEMINI_BASE_URL,
    keyEnv: GEMINI_API_KEY_ENV
  };
};

// --- Model discovery --------------------------------------------------------
// GET /v1beta/models with the key in the header. Only models that support
// `generateContent` AND are plain TEXT models are listed: image, TTS,
// transcription, music, video/omni, agentic (antigravity / deep-research /
// computer-use / robotics) and PREVIEW models are filtered out. Preview is
// excluded deliberately (billing-enabled per Google's own docs), which also
// keeps every listed model on the free usage tier's stable lineup.
const NON_TEXT_MODEL = new RegExp(
  '(' +
    '-tts|' +                 // text-to-speech
    '-image|' +               // image generation
    'imagen|' +               // image generation family (imagen-*)
    'nano-banana|' +          // image generation family
    '-transcribe|' +          // speech-to-text
    '-omni|' +                // video/audio generation
    'lyria|' +                // music generation
    '-robotics|' +            // video-in specialized
    'computer-use|' +         // screen-in specialized
    'antigravity|' +          // managed agent sandbox
    'deep-research|' +        // agentic research
    'customtools|' +          // custom-tool preview variant
    'preview'                 // preview lineup (typically billing-enabled)
  + ')',
  'i'
);
const TEXT_METHODS = new Set(['generateContent']);

// `models/gemini-3.5-flash` -> `gemini-3.5-flash`: the picker stores and the
// health check compares the SAME short name the user sees, and the `models/`
// prefix is re-added only when calling the API.
export const stripGeminiPrefix = (name) => String(name || '').replace(/^models\//, '');
export const withGeminiPrefix = (name) => (/^models\//.test(String(name || '')) ? String(name) : `models/${name}`);

export const isTextGenerationModel = (model) => {
  const name = stripGeminiPrefix(model?.name);
  if (!name) return false;
  const methods = Array.isArray(model?.supportedGenerationMethods) ? model.supportedGenerationMethods : [];
  if (!methods.some((method) => TEXT_METHODS.has(method))) return false;
  return !NON_TEXT_MODEL.test(name);
};

const toGeminiModelEntry = (model) => {
  const name = stripGeminiPrefix(model?.name);
  if (!name) return null;
  const capabilities = ['text-generation'];
  if (model?.thinking) capabilities.push('thinking');
  return {
    name,
    // Verified availability from the static snapshot (see
    // GEMINI_MODEL_STATUS): WORKING / QUOTA_EXHAUSTED /
    // TEMPORARILY_UNAVAILABLE / UNSUPPORTED, or UNVERIFIED when this
    // deployment has no evidence for the model. The picker renders it.
    availability: GEMINI_MODEL_STATUS[name] || 'UNVERIFIED',
    size: null,
    modifiedAt: null,
    parameterSize: null,
    quantization: null,
    capabilities
  };
};

const sortModels = (models) => [...models].sort((a, b) => a.name.localeCompare(b.name));

// Cached discovery for the settings picker + health probe (ONE upstream
// listing per cache window). Cache is keyed by the key ALONE; failures
// expire sooner than successes; NO retry at all on 4xx (a bad key or a
// exhausted quota must never be hammered), one bounded retry on transport
// failure only.
export const createGeminiModelLister = ({
  ttlMs = 30_000,
  failureTtlMs = 10_000,
  timeoutMs = 8000,
  fetchImpl = null,
  now = Date.now
} = {}) => {
  let cached = null;

  return async (config, { refresh = false } = {}) => {
    const base = { keyConfigured: Boolean(config.configured), keyEnv: GEMINI_API_KEY_ENV };

    if (!config.configured) {
      return {
        ...base,
        status: 'OFFLINE',
        code: 'AI_PROVIDER_NOT_CONFIGURED',
        message: `Add ${GEMINI_API_KEY_ENV} to .env to use Gemini.`,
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
    const probe = () => doFetch(`${GEMINI_MODELS_URL}?pageSize=200`, {
      method: 'GET',
      // The key travels ONLY in this documented header — never in the URL.
      headers: { 'x-goog-api-key': config.key },
      signal: AbortSignal.timeout(timeoutMs)
    });

    let response = null;
    let networkFailure = false;
    try {
      response = await probe();
    } catch {
      // One bounded retry for a transport-level failure, then give up.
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
      payload = offline('GEMINI_OFFLINE', 'WHYspace couldn’t reach Google Gemini. Check your internet connection.');
    } else if (response.ok) {
      let parsed = null;
      try {
        parsed = await response.json();
      } catch {
        parsed = null;
      }
      const all = Array.isArray(parsed?.models) ? parsed.models : [];
      const models = sortModels(all
        .filter(isTextGenerationModel)
        .map(toGeminiModelEntry)
        .filter(Boolean)
        // A CONFIRMED-404 model is never presented as usable (the health
        // answer stays honest via the same snapshot). Every other state —
        // quota-exhausted, temporarily unavailable, unverified — STAYS in
        // the listing with its `availability` annotation; nothing is
        // silently dropped or substituted.
        .filter((entry) => entry.availability !== 'UNSUPPORTED'));
      payload = { ...base, status: 'ONLINE', models, count: models.length, modelsParsed: Array.isArray(parsed?.models) };
      ok = true;
    } else if (response.status === 400 || response.status === 401 || response.status === 403) {
      // Google answers a bad key with 400 INVALID_ARGUMENT ("API key not
      // valid") or 401/403 depending on the surface — all are credential
      // failures, never a reason to retry.
      payload = offline('GEMINI_UNAUTHORIZED', `Google Gemini rejected the API key. Check ${GEMINI_API_KEY_ENV} in .env.`);
    } else if (response.status === 429) {
      payload = offline('GEMINI_RATE_LIMITED', 'Google Gemini is limiting requests right now. Try again in a moment.');
    } else {
      payload = offline('GEMINI_UNAVAILABLE', 'Google Gemini is temporarily unreachable. Try again in a moment.');
    }

    cached = { at: now(), fingerprint, payload, ok };
    return payload;
  };
};

// Cached health probe, built ON TOP of the lister: reachability + an HONEST
// answer about the SELECTED model. The official listing alone is NOT proof
// of usability (Google publishes models this account cannot call — the 2.5
// series answers 404), so availability comes from the verified snapshot in
// GEMINI_MODEL_STATUS:
//   * snapshot WORKING            → modelAvailable true
//   * snapshot UNSUPPORTED/QUOTA/TEMPORARY → modelAvailable false + the
//     exact status, so the UI can say WHICH kind of unavailability it is
//   * listed but never verified   → modelAvailable omitted (unknown) +
//     modelStatus UNVERIFIED — never claimed available
//   * not in the live listing     → modelAvailable false (freshness wins)
// Only a real generation proves a model works RIGHT NOW; nothing here probes
// models at startup or per request, and no quota is ever consumed.
export const createGeminiHealthChecker = ({ lister = null, ...opts } = {}) => {
  const catalog = lister || createGeminiModelLister(opts);

  return async (config, { model = config.model } = {}) => {
    const base = {
      provider: 'Google Gemini',
      model,
      keyConfigured: Boolean(config.configured),
      keyEnv: GEMINI_API_KEY_ENV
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

    const wanted = String(model);
    const verified = geminiModelStatus(wanted);
    let modelAvailable = null;
    let modelStatus = null;

    if (listing.modelsParsed) {
      const inListing = listing.models.some((entry) => entry.name === wanted);
      if (verified === 'UNSUPPORTED') {
        // A CONFIRMED 404 is the snapshot's verdict. (The lister filters
        // these models out of the listing itself, so their absence there
        // must not be misread as "not listed".)
        modelAvailable = false;
        modelStatus = 'UNSUPPORTED';
      } else if (!inListing) {
        // The live listing (cached ~30 s) is fresher than any snapshot:
        // Google no longer publishes this model for the key.
        modelAvailable = false;
        modelStatus = 'NOT_LISTED';
      } else if (verified) {
        // For every other verified state the model must actually be listed
        // (publication is not permission — this is the false positive the
        // snapshot fixes for quota/temporary conditions too).
        modelAvailable = verified === 'WORKING';
        modelStatus = verified;
      } else {
        // Listed but never verified here: availability is UNKNOWN, and an
        // unknown is never reported as available.
        modelAvailable = null;
        modelStatus = 'UNVERIFIED';
      }
    } else if (verified) {
      // Listing unparseable, but the snapshot still carries real evidence.
      modelAvailable = verified === 'WORKING';
      modelStatus = verified;
    }

    return {
      ...base,
      status: 'ONLINE',
      ...(modelAvailable === null ? {} : { modelAvailable }),
      ...(modelStatus ? { modelStatus } : {})
    };
  };
};

// --- Error mapping ----------------------------------------------------------
// Fixed copy only; the original message (and anything embedded in it) never
// reaches a dialog. Free-tier protection lives here: quota exhaustion and
// paid-only models get their OWN codes so the UI can tell them apart from a
// temporary rate limit, and none of them is ever retried.
export const toGeminiProviderError = (error) => {
  if (error instanceof AIProviderError) return error;

  const name = String(error?.name || '');
  const status = Number(error?.status ?? error?.response?.status ?? error?.statusCode) || null;
  const message = String(error?.message || '');
  const upstreamStatus = String(error?.error?.status || error?.details?.status || '');
  const upstreamCode = String(error?.error?.code ?? '');
  const combined = `${message} ${upstreamStatus}`;

  // Sanitized identity/timing lifted from the upstream failure (whitelisted
  // scalars only — providerDiagnostics.mjs re-checks before anything is
  // logged): Google's limit discriminator lives in error.details[].reason
  // (RATE_LIMIT_EXCEEDED vs QUOTA_EXCEEDED) and the quota metric name
  // (…PerMinute… vs …PerDay…); Retry-After and the request id come from
  // toHttpError's named-header capture (absent on mid-stream SSE errors).
  const details = Array.isArray(error?.error?.details) ? error.error.details
    : Array.isArray(error?.details) ? error.details : [];
  const reasons = details.map((entry) => String(entry?.reason || '')).filter(Boolean);
  const quotaMetric = details.map((entry) => String(entry?.quotaMetric || entry?.quotaId || '')).filter(Boolean).join(' ');
  const retryAfterSec = parseRetryAfterSeconds(error?.retryAfter) ?? parseRetryAfterFromMessage(message);
  const meta = {
    ...(status ? { httpStatus: status } : {}),
    ...(upstreamStatus ? { upstreamType: upstreamStatus } : {}),
    ...(upstreamCode ? { upstreamCode: String(upstreamCode) } : {}),
    ...(reasons.length ? { upstreamReason: reasons.join(' ') } : {}),
    ...(Number.isFinite(retryAfterSec) && retryAfterSec >= 1 ? { retryAfterSec } : {}),
    ...(error?.requestId ? { requestId: String(error.requestId) } : {})
  };
  const fail = (code, text, failStatus, extra = {}) => new AIProviderError(code, text, failStatus, { ...meta, ...extra });

  if (name === 'AbortError' || (!status && /\btimed? out\b|timeout/i.test(message))) {
    return fail('GEMINI_TIMEOUT', 'Google Gemini took too long to respond. Try again, or shorten your prompt.', 504);
  }
  if (!status && /fetch failed|network|socket hang up|certificate|getaddrinfo|connection error/i.test(message)) {
    return fail('GEMINI_OFFLINE', 'WHYspace couldn’t reach Google Gemini. Check your internet connection, then try again.', 503);
  }

  const httpStatus = status || Number(upstreamCode) || 0;

  // Credentials first: Google reports an invalid key as 400/401/403 with
  // API_KEY_INVALID / "API key not valid" / "API_KEY_INVALID".
  if (httpStatus === 401 || httpStatus === 403 ||
      /API_KEY_INVALID|API key not valid|API key expired|PERMISSION_DENIED/i.test(combined)) {
    // Paid-only / billing required is ALSO a 403 — check before returning.
    if (/billing|BILLING_NOT_ENABLED|paid.*tier|requires.*numeric billing|billing account/i.test(combined)) {
      return fail(
        'GEMINI_PAID_TIER_REQUIRED',
        'The selected Gemini model needs paid billing on this Google account. Choose a free-tier model in Settings → AI model — WHYspace will not enable billing for you.',
        403,
        { limitKind: 'BILLING' }
      );
    }
    return fail('GEMINI_UNAUTHORIZED', `Google Gemini rejected the API key. Check ${GEMINI_API_KEY_ENV} in .env, then restart WHYspace.`, 401);
  }

  if (httpStatus === 429 || upstreamStatus === 'RESOURCE_EXHAUSTED') {
    // Different limits share this branch — never one copy for all of them.
    // The signal is the message wording PLUS Google's own tokens from
    // error.details[] (reason + quota metric). DAY is decided FIRST: Google
    // can append RATE_LIMIT_EXCEEDED to a per-day message, and a daily
    // window must never inherit the "wait a moment" minute copy. The bare
    // word `rate` is deliberately NOT matched — it fires inside unrelated
    // tokens and would mislabel a used-up quota as a momentary limit.
    const signal = `${message} ${reasons.join(' ')} ${quotaMetric}`;
    const isDay = /per[\s_-]*day|\bRPD\b|\bTPD\b|QUOTA_EXCEEDED/i.test(signal);
    const isMinute = /per[\s_-]*minute|\bRPM\b|\bTPM\b|RATE_LIMIT_EXCEEDED|rate limit|too many requests/i.test(signal);
    if (isMinute && !isDay) {
      const limitKind = /token/i.test(`${quotaMetric} ${message}`) ? 'TPM' : 'RPM';
      return fail('GEMINI_RATE_LIMITED', 'Google Gemini is limiting requests right now. Wait a moment, then try again.', 429, { limitType: 'MINUTE', limitKind });
    }
    return fail(
      'GEMINI_QUOTA_EXHAUSTED',
      'This Gemini model’s free-tier quota is used up. It resets later today — try again then, or choose another model in Settings → AI model.',
      429,
      { limitType: isDay ? 'DAY' : 'QUOTA' }
    );
  }

  if (httpStatus === 404 || upstreamStatus === 'NOT_FOUND' || /not found/i.test(message)) {
    return fail('GEMINI_MODEL_NOT_FOUND', 'Google Gemini doesn’t offer the selected model. Choose another model in Settings → AI model.', 404);
  }

  if (httpStatus === 400 || httpStatus === 422 || upstreamStatus === 'INVALID_ARGUMENT') {
    // Oversized payload: a distinct rejection with a distinct fix (shorten
    // the conversation). The generic "adjust your prompt" would send the
    // user down the wrong path, and it must never be retried as-is.
    if (/too large|exceeds.{0,40}(?:size|length|token)|request size/i.test(message)) {
      return fail('GEMINI_REQUEST_REJECTED', 'Google Gemini says this request is too large for the selected model. Shorten the conversation or start a new one, then try again.', 400, { limitType: 'SIZE' });
    }
    return fail('GEMINI_REQUEST_REJECTED', 'Google Gemini could not accept this request. Adjust your prompt, then try again.', 400);
  }

  // 500 and 503 are DIFFERENT upstream conditions and get different codes,
  // so the UI can tell an internal server error apart from a temporary
  // unavailability (429/404/timeout already have their own codes above and
  // below).
  if (httpStatus === 500 || upstreamStatus === 'INTERNAL') {
    return fail('GEMINI_INTERNAL_ERROR', 'Google Gemini hit an internal error while generating. This is on Google’s side — try again in a moment.', 502);
  }

  if (httpStatus >= 500 && httpStatus < 600) {
    return fail('GEMINI_UNAVAILABLE', 'Google Gemini had a temporary problem. Try again in a moment.', 502);
  }

  return fail('GEMINI_UNAVAILABLE', 'Google Gemini had a temporary problem. Try again in a moment.', 502);
};

// --- Generation -------------------------------------------------------------
const toRequestBody = (messages, systemPrompt) => {
  const contents = messages
    .filter((message) => message?.content)
    .map((message) => ({
      role: message.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: String(message.content) }]
    }));
  return {
    ...(systemPrompt ? { system_instruction: { parts: [{ text: systemPrompt }] } } : {}),
    contents,
    generationConfig: {}
  };
};

// Google's SSE/events include `thought` parts for reasoning models; those are
// internal reasoning, NOT the answer — never render them as the response.
const textFromEvent = (event) => {
  const candidate = Array.isArray(event?.candidates) ? event.candidates[0] : null;
  const parts = Array.isArray(candidate?.content?.parts) ? candidate.content.parts : [];
  let text = '';
  for (const part of parts) {
    if (part?.thought === true) continue;
    if (typeof part?.text === 'string') text += part.text;
  }
  return text;
};

// Read an upstream HTTP failure (Google returns JSON {error:{code,message,
// status, details[]}}) into an error object toGeminiProviderError can
// classify. Only NAMED headers are lifted off the response — Retry-After
// (the delay Google asks for) and Google's request id (ties a diagnostic
// line to Google's own logs). The header bag itself is never copied: it
// would carry set-cookie and any future sensitive field.
const toHttpError = async (response) => {
  let body = null;
  try {
    body = await response.json();
  } catch {
    body = null;
  }
  const error = new Error(body?.error?.message || `Gemini HTTP ${response.status}`);
  error.status = response.status;
  if (body?.error) error.error = body.error;
  error.retryAfter = readHeaderValue(response.headers, 'retry-after');
  error.requestId = readHeaderValue(response.headers, 'x-request-id')
    || readHeaderValue(response.headers, 'x-goog-request-id');
  return error;
};

const createGeminiProvider = (config, { fetchImpl = null, timeout = 120_000 } = {}) => {
  const doFetch = (...args) => (fetchImpl || globalThis.fetch)(...args);

  // Returns { response, finish }: the caller MUST call finish() exactly once
  // (clears the timeout and the caller-signal listener). The timer stays
  // armed until then, so a hung STREAM cannot outlive the deadline either.
  const call = async ({ model, messages, systemPrompt, stream, signal, onChunk = null }) => {
    if (!config.configured) {
      throw new AIProviderError('AI_PROVIDER_NOT_CONFIGURED', `No ${GEMINI_API_KEY_ENV} is configured. Add it to .env, then restart WHYspace.`, 503);
    }
    const shortModel = stripGeminiPrefix(model);
    const endpoint = `${GEMINI_BASE_URL}/v1beta/models/${encodeURIComponent(shortModel)}:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`;
    // The key travels ONLY in this header — never appended to the URL.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(new Error('timeout')), timeout);
    const abortFromCaller = () => controller.abort(signal?.reason || new Error('aborted'));
    signal?.addEventListener('abort', abortFromCaller, { once: true });
    const finish = () => {
      clearTimeout(timeoutId);
      signal?.removeEventListener?.('abort', abortFromCaller);
    };

    let response;
    try {
      response = await doFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': config.key },
        body: JSON.stringify(toRequestBody(messages, systemPrompt)),
        signal: controller.signal
      });
    } catch (error) {
      finish();
      if (signal?.aborted) throw error; // caller cancelled: route handles it
      if (controller.signal.aborted) throw new AIProviderError('GEMINI_TIMEOUT', 'Google Gemini took too long to respond. Try again, or shorten your prompt.', 504);
      throw toGeminiProviderError(error);
    }
    if (!response.ok) {
      const failure = await toHttpError(response);
      finish();
      throw toGeminiProviderError(failure);
    }
    return { response, finish };
  };

  const generate = async (messages, { signal, model } = {}) => {
    const systemPrompt = messages.find((message) => message.role === 'system')?.content || '';
    const chatMessages = messages.filter((message) => message.role !== 'system');
    const startedAt = Date.now();
    const { response, finish } = await call({ model, messages: chatMessages, systemPrompt, stream: false, signal });
    let parsed = null;
    try {
      parsed = await response.json();
    } catch {
      parsed = null;
    } finally {
      finish();
    }
    const text = textFromEvent(parsed);
    if (!text.trim()) throw new Error('The model returned an empty response.');
    return {
      text,
      provider: 'Google Gemini',
      model: stripGeminiPrefix(model),
      streaming: false,
      metrics: { backendMs: Date.now() - startedAt }
    };
  };

  const generateStream = (messages, { signal, model, onChunk = null } = {}) => {
    const state = { finalPayload: null };
    const iterator = (async function* () {
      const systemPrompt = messages.find((message) => message.role === 'system')?.content || '';
      const chatMessages = messages.filter((message) => message.role !== 'system');
      const startedAt = Date.now();
      const { response, finish } = await call({ model, messages: chatMessages, systemPrompt, stream: true, signal, onChunk });

      try {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let text = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const line of lines) {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) continue;
            const payload = trimmed.slice(5).trim();
            if (!payload || payload === '[DONE]') continue;
            let event = null;
            try {
              event = JSON.parse(payload);
            } catch {
              continue;
            }
            if (event?.error) throw toGeminiProviderError({ status: event.error.code, error: event.error, message: event.error.message });
            const piece = textFromEvent(event);
            if (!piece) continue;
            text += piece;
            onChunk?.();
            yield piece;
          }
        }
        if (!text.trim()) throw new Error('The model returned an empty response.');
        state.finalPayload = {
          text,
          model: stripGeminiPrefix(model),
          provider: 'Google Gemini',
          streaming: true,
          metrics: { backendMs: Date.now() - startedAt }
        };
      } finally {
        finish();
        try { await response.body?.cancel?.(); } catch { /* stream already closed */ }
      }
    })();

    return {
      [Symbol.asyncIterator]: () => iterator[Symbol.asyncIterator](),
      get finalPayload() { return state.finalPayload; }
    };
  };

  const healthCheck = async ({ model = config.model } = {}) => {
    const checker = createGeminiHealthChecker();
    return checker(config, { model });
  };

  return { name: 'Google Gemini', model: config.model, generate, generateStream, healthCheck };
};

export { createGeminiProvider };
