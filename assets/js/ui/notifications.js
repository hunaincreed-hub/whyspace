// WHYspace shared notification system — the single place that decides HOW a
// piece of feedback is shown, and the single dialog/toast implementation that
// shows it.
//
// Why this exists: errors used to be scattered across inline red strings,
// form error lines, task-card notes, and status text with no consistent rule
// for what deserves a modal. This module centralizes three things:
//
//   1. Classification  — an explicit CATEGORY (from HTTP status / error code /
//      explicit provenance) plus an INTENT (what kind of message this is).
//      Classification NEVER inspects message wording: text that merely
//      contains "error", "warning", or "failed" is still ordinary content.
//   2. Copy            — describeError() maps every category to a short,
//      safe, user-facing title/message. Raw backend text is only ever echoed
//      when a caller explicitly marks it user-authored AND the category is
//      allowed to echo (never for authorization failures), and even then it
//      passes through redactDetails() (first line only, paths removed,
//      length capped) so stacks and file paths can never reach a dialog.
//   3. Presentation    — planNotification() is a pure decision function
//      (dialog | toast | inline | none) used by every feature; the thin DOM
//      layer below renders the ONE modal dialog (#notify-dialog) and the ONE
//      toast region (#toast-region) declared in index.html.
//
// Presentation rules (see product spec):
//   - dialog  : significant errors that interrupt or block an action
//   - toast   : non-blocking success/confirmation
//   - inline  : validation, warnings, degraded features, contextual notes —
//               rendered by the feature's own component next to the input
//   - none    : progress, ordinary conversation content, cancellations,
//               flow-control guards
//
// Node-safe by design: no DOM access at module scope, so the test suites can
// import this file (and its importers) under plain `node --test`.

import { icon } from './icons.js';

export const CATEGORY = Object.freeze({
  AUTHORIZATION: 'authorization',
  CONNECTION: 'connection',
  SERVER: 'server',
  RATE_LIMIT: 'rate_limit',
  TIMEOUT: 'timeout',
  MODEL: 'model',
  NOT_FOUND: 'not_found',
  VALIDATION: 'validation',
  CONFLICT: 'conflict',
  DEGRADED: 'degraded',
  PAYMENT: 'payment',          // 402 — usage credits required; stop and inform
  CREDENTIALS: 'credentials',   // API key missing/invalid; stop and inform
  ABORTED: 'aborted',
  NONE: 'none',
  UNKNOWN: 'unknown'
});

export const INTENT = Object.freeze({
  PROGRESS: 'progress',       // "Searching the web…" — rendered by the pulse/status line
  CONTENT: 'content',         // assistant/user text — never notified
  SUCCESS: 'success',         // toast (or silent)
  INFO: 'info',               // inline informational copy
  WARNING: 'warning',         // inline non-blocking warning
  VALIDATION: 'validation',   // inline, next to the field
  ERROR: 'error',             // significant failure — dialog unless recoverable
  CANCELLED: 'cancelled'      // user stopped/dismissed — never notified
});

// Categories that stay next to the control that produced them because the
// user can fix them in place without losing context.
const INLINE_CATEGORIES = new Set([CATEGORY.VALIDATION, CATEGORY.CONFLICT, CATEGORY.DEGRADED]);

// Categories whose backend wording must NEVER be shown, even if a caller
// passes serverMessageUsable. Permission and credential copy especially has
// to be ours — a backend message could carry key material or auth detail.
const NEVER_ECHO = new Set([CATEGORY.AUTHORIZATION, CATEGORY.CREDENTIALS, CATEGORY.PAYMENT, CATEGORY.ABORTED, CATEGORY.NONE]);

// Explicit code → category provenance, checked BEFORE the HTTP status so a
// search outcome like SEARCH_NO_RESULTS (served as 404) is treated as the
// degraded web-search feature it is, never as "the page is missing".
const CODE_CATEGORY = Object.freeze({
  SEARCH_BLOCKED: CATEGORY.DEGRADED,
  SEARCH_TIMEOUT: CATEGORY.DEGRADED,
  SEARCH_NO_RESULTS: CATEGORY.DEGRADED,
  SEARCH_ERROR: CATEGORY.DEGRADED,
  SEARCH_PROVIDER_UNAVAILABLE: CATEGORY.DEGRADED,
  // Tavily could not be reached or rejected the request (server/tavily.mjs):
  // still the degraded web-search feature — served as 502, never a generic
  // server error.
  SEARCH_PROVIDER_ERROR: CATEGORY.DEGRADED,
  // Tavily's server-side failure: a 500 is its own condition (served 502).
  SEARCH_UPSTREAM_ERROR: CATEGORY.DEGRADED,
  // Missing or rejected Tavily API key (served 401): a CREDENTIALS problem,
  // classified BEFORE the status so it never reads as a session problem —
  // and credentials copy is never echoed from the backend.
  SEARCH_AUTH_ERROR: CATEGORY.CREDENTIALS,
  OLLAMA_OFFLINE: CATEGORY.CONNECTION,
  OLLAMA_GENERATION_ERROR: CATEGORY.CONNECTION,
  OLLAMA_TIMEOUT: CATEGORY.TIMEOUT,
  OLLAMA_MODEL_NOT_FOUND: CATEGORY.MODEL,
  AI_PROVIDER_NOT_CONFIGURED: CATEGORY.SERVER,
  AI_RATE_LIMITED: CATEGORY.RATE_LIMIT,
  AI_MODEL_NOT_FOUND: CATEGORY.MODEL,
  AI_MODEL_INVALID: CATEGORY.VALIDATION,
  AI_TIMEOUT: CATEGORY.TIMEOUT,
  AI_PROVIDER_UNAVAILABLE: CATEGORY.CONNECTION,
  // Google Gemini (server/gemini.mjs) — classified before any status.
  GEMINI_UNAUTHORIZED: CATEGORY.CREDENTIALS,
  GEMINI_PAID_TIER_REQUIRED: CATEGORY.PAYMENT,
  GEMINI_RATE_LIMITED: CATEGORY.RATE_LIMIT,
  GEMINI_QUOTA_EXHAUSTED: CATEGORY.RATE_LIMIT,
  GEMINI_MODEL_NOT_FOUND: CATEGORY.MODEL,
  GEMINI_REQUEST_REJECTED: CATEGORY.VALIDATION,
  // 503 (temporary unavailability) and 500 (upstream internal error) are
  // DIFFERENT Google-side conditions with different codes, so the dialog
  // can distinguish them (both sit in SERVER, and code copy below gives
  // each its own wording).
  GEMINI_UNAVAILABLE: CATEGORY.SERVER,
  GEMINI_INTERNAL_ERROR: CATEGORY.SERVER,
  GEMINI_OFFLINE: CATEGORY.CONNECTION,
  GEMINI_TIMEOUT: CATEGORY.TIMEOUT,
  // Groq (server/groq.mjs) — classified before any status.
  GROQ_UNAUTHORIZED: CATEGORY.CREDENTIALS,
  GROQ_RATE_LIMITED: CATEGORY.RATE_LIMIT,
  GROQ_QUOTA_EXHAUSTED: CATEGORY.RATE_LIMIT,
  // A per-DAY Groq limit is a quota exhaustion, not a momentary wait — its
  // own code so the copy can say "resets later today" instead of "wait a
  // moment". Billing and oversized requests are their own failures too.
  GROQ_DAILY_QUOTA_EXHAUSTED: CATEGORY.RATE_LIMIT,
  GROQ_BILLING_REQUIRED: CATEGORY.PAYMENT,
  GROQ_REQUEST_TOO_LARGE: CATEGORY.VALIDATION,
  GROQ_MODEL_NOT_FOUND: CATEGORY.MODEL,
  GROQ_REQUEST_REJECTED: CATEGORY.VALIDATION,
  GROQ_UNAVAILABLE: CATEGORY.SERVER,
  GROQ_OFFLINE: CATEGORY.CONNECTION,
  GROQ_TIMEOUT: CATEGORY.TIMEOUT
});

// Codes where "Try again" cannot help until the operator changes something
// (a key, a model name, credits). Rate limits and outages stay retryable —
// but only when the user asks; nothing retries on its own.
const CODE_RETRYABLE = Object.freeze({
  AI_PROVIDER_NOT_CONFIGURED: false,
  // Tavily search: a missing/rejected key is a .env change ("try again"
  // cannot help), while an upstream 500 clears on Tavily's side — a manual
  // retry may help, but nothing ever retries on its own.
  SEARCH_AUTH_ERROR: false,
  SEARCH_UPSTREAM_ERROR: true,
  // Gemini: a rejected key or a paid-only model needs a config/account
  // change; a rate limit waits out on its own; an EXHAUSTED free quota does
  // not reset in seconds, so "try again" is not the honest advice — the
  // copy points at waiting for the reset or choosing another model.
  GEMINI_UNAUTHORIZED: false,
  GEMINI_PAID_TIER_REQUIRED: false,
  GEMINI_MODEL_NOT_FOUND: false,
  GEMINI_REQUEST_REJECTED: false,
  GEMINI_RATE_LIMITED: true,
  GEMINI_QUOTA_EXHAUSTED: false,
  GEMINI_UNAVAILABLE: true,
  // A 500 is Google's own server error — "try again" may help once the
  // upstream recovers, but it never retries on its own.
  GEMINI_INTERNAL_ERROR: true,
  GEMINI_OFFLINE: true,
  GEMINI_TIMEOUT: true,
  // Groq: same rules as Gemini.
  GROQ_UNAUTHORIZED: false,
  GROQ_MODEL_NOT_FOUND: false,
  GROQ_REQUEST_REJECTED: false,
  GROQ_RATE_LIMITED: true,
  GROQ_QUOTA_EXHAUSTED: false,
  // Daily/billing/oversized: "try again" cannot help until the window
  // resets, the account changes, or the conversation gets shorter — the
  // copy says which, and nothing retries on its own.
  GROQ_DAILY_QUOTA_EXHAUSTED: false,
  GROQ_BILLING_REQUIRED: false,
  GROQ_REQUEST_TOO_LARGE: false,
  GROQ_UNAVAILABLE: true,
  GROQ_OFFLINE: true,
  GROQ_TIMEOUT: true
});

// Codes that need their OWN wording regardless of category, because the fix
// is a specific configuration change and the message must name it. Sits below
// caller-authored title/message, above the category copy.
const CODE_COPY = Object.freeze({
  AI_PROVIDER_NOT_CONFIGURED: {
    default: { title: 'AI provider not configured', message: 'This AI provider has no API key configured. Add it to your .env file, then restart WHYspace.', retryable: false },
    ai: { title: 'AI provider not configured', message: 'The selected AI provider has no API key configured. Add it to your .env file, then restart WHYspace.', retryable: false },
    'ai-gemini': { title: 'Gemini not configured', message: 'Gemini has no API key yet. Add GEMINI_API_KEY to your .env file, then restart WHYspace.', retryable: false },
    'ai-groq': { title: 'Groq not configured', message: 'Groq has no API key yet. Add GROQ_API_KEY to your .env file, then restart WHYspace.', retryable: false }
  },
  // A model name that failed validation server-side (it is never substituted).
  AI_MODEL_INVALID: {
    default: { title: 'That model name isn’t valid', message: 'Choose a model from the list in Settings → AI model, then try again.', retryable: false }
  },
  // Tavily search (server/tavily.mjs): a missing or rejected key is fixed
  // only in .env. Credentials copy is never echoed from the backend, so this
  // wording is authoritative for BOTH "missing" and "rejected" — and it
  // contains the exact instruction the health endpoint also shows.
  SEARCH_AUTH_ERROR: {
    default: { title: 'Tavily API key required', message: 'Add TAVILY_API_KEY to your .env file and restart WHYspace. If it is already set, Tavily rejected the key — check its value at https://app.tavily.com/.', retryable: false }
  },
  // Tavily HTTP 500: its own condition, distinct from a timeout, a rate
  // limit and a network failure (server/tavily.mjs → SEARCH_UPSTREAM_ERROR).
  SEARCH_UPSTREAM_ERROR: {
    default: { title: 'Tavily server error', message: 'Tavily hit an internal server error while searching. This is on Tavily’s side — try again in a moment.', retryable: true }
  },
  // A free-tier quota that is USED UP (not a momentary rate limit): the copy
  // says so plainly and never suggests enabling paid billing.
  GEMINI_QUOTA_EXHAUSTED: {
    default: { title: 'Gemini free quota used up', message: 'This Gemini model’s free-tier quota is used up for now. It resets later today — try again then, or choose another model in Settings → AI model.', retryable: false },
    'ai-gemini': { title: 'Gemini free quota used up', message: 'This Gemini model’s free-tier quota is used up for now. It resets later today — try again then, or choose another model in Settings → AI model.', retryable: false }
  },
  GEMINI_PAID_TIER_REQUIRED: {
    default: { title: 'This model needs paid billing', message: 'The selected Gemini model requires paid billing on this Google account. Choose a free-tier model in Settings → AI model — WHYspace will not enable billing for you.', retryable: false },
    'ai-gemini': { title: 'This model needs paid billing', message: 'The selected Gemini model requires paid billing on this Google account. Choose a free-tier model in Settings → AI model — WHYspace will not enable billing for you.', retryable: false }
  },
  // HTTP 503 and HTTP 500 are different upstream conditions: the dialog must
  // say WHICH one happened (temporary unavailability vs an internal error),
  // with fixed sanitized copy only.
  GEMINI_UNAVAILABLE: {
    default: { title: 'Gemini temporarily unavailable', message: 'Google Gemini is temporarily unavailable right now. Try again in a moment.', retryable: true },
    'ai-gemini': { title: 'Gemini temporarily unavailable', message: 'Google Gemini is temporarily unavailable right now. Try again in a moment.', retryable: true }
  },
  GEMINI_INTERNAL_ERROR: {
    default: { title: 'Gemini server error', message: 'Google Gemini hit an internal error while generating this response. This is on Google’s side — try again in a moment.', retryable: true },
    'ai-gemini': { title: 'Gemini server error', message: 'Google Gemini hit an internal error while generating this response. This is on Google’s side — try again in a moment.', retryable: true }
  },
  GROQ_QUOTA_EXHAUSTED: {
    default: { title: 'Groq free quota used up', message: 'Your Groq free-plan quota for this window is used up. It resets soon — try again then, or choose another model in Settings → AI model.', retryable: false },
    'ai-groq': { title: 'Groq free quota used up', message: 'Your Groq free-plan quota for this window is used up. It resets soon — try again then, or choose another model in Settings → AI model.', retryable: false }
  },
  // A per-DAY limit does not clear "in a moment" — the copy must say so.
  GROQ_DAILY_QUOTA_EXHAUSTED: {
    default: { title: 'Groq daily quota used up', message: 'Your Groq daily quota is used up for now. It resets later today — try again then, or choose another model in Settings → AI model.', retryable: false },
    'ai-groq': { title: 'Groq daily quota used up', message: 'Your Groq daily quota is used up for now. It resets later today — try again then, or choose another model in Settings → AI model.', retryable: false }
  },
  // Groq HTTP 413: the request itself is too large — the fix is a shorter
  // conversation, never a wait and never a blind retry.
  GROQ_REQUEST_TOO_LARGE: {
    default: { title: 'Request too large', message: 'Groq says this request is too large for the model’s current token limit. Shorten the conversation or start a new one, then try again.', retryable: false },
    'ai-groq': { title: 'Request too large', message: 'Groq says this request is too large for the model’s current token limit. Shorten the conversation or start a new one, then try again.', retryable: false }
  },
  GROQ_BILLING_REQUIRED: {
    default: { title: 'Usage restricted', message: 'Groq didn’t allow this request on the current plan. Check the Groq account for this key, then try again.', retryable: false },
    'ai-groq': { title: 'Usage restricted', message: 'Groq didn’t allow this request on the current plan. Check the Groq account for this key, then try again.', retryable: false }
  }
});

// Provider id → notification context. Exported so every surface (chat errors,
// settings probes, Orbit) maps a provider to the SAME copy instead of
// hard-coding per-provider checks that would go stale when a provider is
// added or removed. Unknown ids fall back to the generic local-AI context —
// never to a cloud one.
const PROVIDER_CONTEXTS = Object.freeze({
  ollama: 'ai',
  gemini: 'ai-gemini',
  groq: 'ai-groq'
});
export const notificationContextFor = (providerId) => PROVIDER_CONTEXTS[providerId] || 'ai';

const ERROR_COPY = Object.freeze({
  // authorization (with its cloud variant) is declared next to the other
  // credential/payment copy below.
  connection: {
    default: { title: 'Couldn’t connect', message: 'WHYspace couldn’t reach the server. Check your connection, then try again.', retryable: true },
    ai: {
      title: 'Couldn’t connect',
      message: 'WHYspace couldn’t connect to your local AI model. Check that the model service is running, then try again.',
      retryable: true
    },
    // Each cloud provider names ITS host — the request went to THAT cloud.
    'ai-gemini': { title: 'Couldn’t connect', message: 'WHYspace couldn’t reach Google Gemini. Check your internet connection, then try again.', retryable: true },
    'ai-groq': { title: 'Couldn’t connect', message: 'WHYspace couldn’t reach Groq. Check your internet connection, then try again.', retryable: true },
    conversations: {
      title: 'Couldn’t load conversations',
      message: 'WHYspace couldn’t load your saved conversations. They may still be on this device — try again in a moment.',
      retryable: true
    }
  },
  server: {
    default: { title: 'Something went wrong', message: 'Something went wrong while completing your request. Please try again.', retryable: true },
    'ai-gemini': { title: 'Gemini problem', message: 'Google Gemini had a temporary problem. Try again in a moment.', retryable: true },
    'ai-groq': { title: 'Groq problem', message: 'Groq had a temporary problem. Try again in a moment.', retryable: true },
    conversations: {
      title: 'Couldn’t load conversations',
      message: 'WHYspace couldn’t load your saved conversations right now. Please try again.',
      retryable: true
    }
  },
  rate_limit: {
    default: { title: 'Please wait a moment', message: 'Too many requests right now. Wait a moment, then try again.', retryable: true },
    ai: { title: 'Please wait a moment', message: 'The AI provider is receiving too many requests. Wait a moment, then try again.', retryable: true },
    'ai-gemini': { title: 'Please wait a moment', message: 'Google Gemini is limiting requests right now. Wait a moment, then try again.', retryable: true },
    'ai-groq': { title: 'Please wait a moment', message: 'Groq is limiting requests right now. Wait a moment, then try again.', retryable: true }
  },
  timeout: {
    default: { title: 'This is taking too long', message: 'WHYspace couldn’t finish in time. Please try again.', retryable: true },
    ai: { title: 'This is taking too long', message: 'The model took too long to respond. Try again, or shorten your prompt.', retryable: true },
    'ai-gemini': { title: 'This is taking too long', message: 'Google Gemini took too long to respond. Try again, or shorten your prompt.', retryable: true },
    'ai-groq': { title: 'This is taking too long', message: 'Groq took too long to respond. Try again, or shorten your prompt.', retryable: true }
  },
  model: {
    // Models are now chosen per provider in Settings → AI model, so the fix
    // we point to is that picker — not a restart, and never an automatic
    // swap to another model.
    default: { title: 'Model unavailable', message: 'WHYspace couldn’t use the selected AI model. Open Settings → AI model and choose a model that is available, then try again.', retryable: true },
    ai: { title: 'Model unavailable', message: 'WHYspace couldn’t use the selected AI model. Open Settings → AI model and choose a model that is available, then try again.', retryable: true },
    'ai-gemini': { title: 'Gemini model unavailable', message: 'Google Gemini doesn’t offer the selected model right now. Open Settings → AI model and choose another Gemini model, then try again.', retryable: false },
    'ai-groq': { title: 'Groq model unavailable', message: 'Groq doesn’t offer the selected model right now. Open Settings → AI model and choose another Groq model, then try again.', retryable: false }
  },
  // A request the provider refused on the free plan: stop, inform, never
  // retry automatically, NEVER suggest enabling paid billing.
  payment: {
    default: {
      title: 'Usage needs payment',
      message: 'The AI provider didn’t allow this request on the free plan. Choose a free-tier model in Settings → AI model — WHYspace will not enable billing for you.',
      retryable: false
    },
    // Gemini's paid-tier answer: NEVER suggest enabling billing — point at
    // picking a free-tier model instead.
    'ai-gemini': {
      title: 'This model needs paid billing',
      message: 'The selected Gemini model requires paid billing on this Google account. Choose a free-tier model in Settings → AI model — WHYspace will not enable billing for you.',
      retryable: false
    },
    'ai-groq': {
      title: 'Usage restricted',
      message: 'Groq didn’t allow this request on the free plan. Choose another model in Settings → AI model, or check your Groq account, then try again.',
      retryable: false
    }
  },
  // 401/403 on a provider path — a configuration problem, not a user typo.
  credentials: {
    default: {
      title: 'API key not accepted',
      message: 'The AI provider didn’t accept the API key. Check your .env file, then restart WHYspace.',
      retryable: false
    },
    // Each provider names ITS env var — the user fixes exactly that line.
    'ai-gemini': {
      title: 'API key not accepted',
      message: 'Google Gemini didn’t accept the API key. Check GEMINI_API_KEY in your .env file, then restart WHYspace.',
      retryable: false
    },
    'ai-groq': {
      title: 'API key not accepted',
      message: 'Groq didn’t accept the API key. Check GROQ_API_KEY in your .env file, then restart WHYspace.',
      retryable: false
    }
  },
  authorization: {
    default: { title: 'Access denied', message: 'You don’t have permission to access this resource.', retryable: false },
    orbit: {
      title: 'Developer access required',
      message: 'This resource is available only to authorized developers. You can continue using the features available to your account.',
      retryable: false
    },
    conversations: { title: 'Sign-in required', message: 'Sign in to load your saved conversations on this device.', retryable: false },
    'ai-gemini': { title: 'Gemini access denied', message: 'Google Gemini didn’t accept this request. Check GEMINI_API_KEY in your .env file, then restart WHYspace.', retryable: false },
    'ai-groq': { title: 'Groq access denied', message: 'Groq didn’t accept this request. Check GROQ_API_KEY in your .env file, then restart WHYspace.', retryable: false }
  },
  not_found: { default: { title: 'Not found', message: 'The item you tried to open no longer exists.', retryable: false } },
  validation: { default: { title: 'Check your input', message: 'Some details need attention before this can continue.', retryable: false } },
  conflict: { default: { title: 'Couldn’t complete that', message: 'This conflicts with the current state. Refresh, then try again.', retryable: false } },
  degraded: {
    default: { title: 'Web search unavailable', message: 'Live web search was unavailable, so this answer was not verified against live sources.', retryable: false }
  },
  unknown: { default: { title: 'Something went wrong', message: 'Your request could not be completed. Please try again.', retryable: true } },
  aborted: { default: { title: '', message: '', retryable: false } },
  none: { default: { title: '', message: '', retryable: false } }
});

// --- Classification ---------------------------------------------------------

// Status code → category. Pure and exhaustive by rule, never by wording.
export const classifyStatus = (status) => {
  const value = Number(status);
  if (!Number.isFinite(value) || value === 0) return null;
  if (value === 401 || value === 403) return CATEGORY.AUTHORIZATION;
  if (value === 402) return CATEGORY.PAYMENT;
  if (value === 404) return CATEGORY.NOT_FOUND;
  if (value === 409) return CATEGORY.CONFLICT;
  if (value === 400 || value === 422) return CATEGORY.VALIDATION;
  if (value === 429) return CATEGORY.RATE_LIMIT;
  if (value === 499) return CATEGORY.ABORTED;      // local convention: request cancelled
  if (value === 504) return CATEGORY.TIMEOUT;
  if (value >= 500) return CATEGORY.SERVER;
  if (value >= 400) return CATEGORY.VALIDATION;    // other 4xx: malformed/denied request
  return null;
};

// Resolve the category from EXPLICIT provenance in this order:
// category → cancellation → network → code → status → unknown.
// Message text is deliberately never consulted.
export const categorize = (source = {}) => {
  if (source.category) return source.category;
  const status = Number(source.status);
  if (source.cancelled || source.kind === 'aborted' || source.name === 'AbortError' || status === 499) {
    return CATEGORY.ABORTED;
  }
  if (source.kind === 'network') return CATEGORY.CONNECTION;
  if (source.code && CODE_CATEGORY[source.code]) return CODE_CATEGORY[source.code];
  const byStatus = classifyStatus(source.status);
  if (byStatus) return byStatus;
  return CATEGORY.UNKNOWN;
};

// Defensive redaction for the (explicitly allowed) cases where backend
// wording is echoed: first line only — stack traces die here — absolute
// paths removed, hard length cap.
export const redactDetails = (value) => String(value ?? '')
  .split(/\r?\n/)[0]
  .replace(/(^|[\s(])([A-Za-z]:\\[^\s)]+|\/[^\s)]+)/g, '$1[path]')
  .trim()
  .slice(0, 300);

// --- Copy -------------------------------------------------------------------

// Map a category (+ optional feature context) to the dialog copy.
// Precedence: explicit caller title/message (trusted code) > echoed backend
// text (only when usable AND allowed for this category) > fixed safe copy.
export const describeError = (category, options = {}) => {
  const { context, serverMessage, serverMessageUsable, title, message, retryable, code } = options;
  const table = ERROR_COPY[category] || ERROR_COPY.unknown;
  // A code-specific copy (e.g. "add GEMINI_API_KEY") beats the category copy:
  // it tells the user exactly which configuration to fix.
  const codeCopy = code && CODE_COPY[code]
    ? (CODE_COPY[code][context] || CODE_COPY[code].default)
    : null;
  const copy = codeCopy || table[context] || table.default;
  const echoAllowed = Boolean(serverMessageUsable) && !NEVER_ECHO.has(category);
  const echoed = echoAllowed && typeof serverMessage === 'string' && serverMessage.trim()
    ? redactDetails(serverMessage)
    : '';
  const resolvedMessage = message || echoed || copy.message;
  const resolvedTitle = title || copy.title;
  return {
    category,
    title: resolvedTitle,
    message: resolvedMessage,
    retryable: typeof retryable === 'boolean' ? retryable : copy.retryable,
    tone: 'error',
    icon: 'triangle-alert',
    dismissible: true
  };
};

// --- Decision ---------------------------------------------------------------

const DIALOG_MESSAGE_LIMIT = 420;

// Pure: decide how one piece of feedback should be presented, and with what
// model. Every feature routes through this — there is no other rule.
// `message` is caller-authored copy (trusted, wins over everything);
// `serverMessage` is backend text (echoed only when serverMessageUsable says
// so AND the category allows it).
export const planNotification = (input = {}) => {
  const intent = input.intent || INTENT.ERROR;
  const category = categorize(input);

  // Never notify: cancellations, flow-control guards, aborts.
  if (intent === INTENT.CANCELLED || category === CATEGORY.ABORTED || category === CATEGORY.NONE) {
    return { display: 'none', model: null };
  }
  // Routine progress and ordinary conversation content are never dialogs.
  if (intent === INTENT.PROGRESS || intent === INTENT.CONTENT) {
    return { display: 'none', model: null };
  }
  if (intent === INTENT.SUCCESS) {
    if (input.silent) return { display: 'none', model: null };
    return {
      display: 'toast',
      model: {
        tone: 'success',
        title: '',
        message: String(input.message || ''),
        retryable: false,
        key: `success|${input.message || ''}`
      }
    };
  }
  // Info / warnings / recoverable validation stay in their own component.
  if (intent === INTENT.INFO || intent === INTENT.WARNING || intent === INTENT.VALIDATION) {
    const message = String(input.message ?? input.serverMessage ?? '');
    return {
      display: 'inline',
      model: { tone: 'info', title: '', message, retryable: false, key: `inline|${message}` }
    };
  }

  // intent === ERROR
  const codeRetryable = input.code && Object.prototype.hasOwnProperty.call(CODE_RETRYABLE, input.code)
    ? CODE_RETRYABLE[input.code]
    : undefined;
  const model = describeError(category, { ...input, retryable: input.retryable ?? codeRetryable });
  // Provider-requested wait (retry timing): when the server relayed an
  // explicit Retry-After as a NUMBER, tell the user how long — but only on
  // a retryable failure (a used-up daily quota must not promise a seconds-
  // scale wait). The value is sanitized server-side; nothing is ever parsed
  // out of message text here, and nothing retries on its own.
  const waitSeconds = Number(input.retryAfter);
  if (model.retryable && Number.isFinite(waitSeconds) && waitSeconds >= 1) {
    model.message = `${model.message} Try again in ~${Math.ceil(waitSeconds)}s.`;
  }
  if (INLINE_CATEGORIES.has(category)) {
    return { display: 'inline', model };
  }
  if (model.message.length > DIALOG_MESSAGE_LIMIT) {
    model.message = `${model.message.slice(0, DIALOG_MESSAGE_LIMIT - 1)}…`;
  }
  model.key = `${category}|${model.title}|${model.message}`;
  return { display: 'dialog', model };
};

// Actions actually available for a dialog: a retry entry appears only when
// the category is retryable AND the caller supplied a working retry.
export const dialogActions = (model = {}, { retry = null } = {}) => {
  const actions = [];
  if (model.retryable && typeof retry === 'function') {
    actions.push({ id: 'retry', label: 'Try again', variant: 'secondary', run: retry });
  }
  actions.push({ id: 'dismiss', label: model.dismissLabel || 'Got it', variant: 'primary' });
  return actions;
};

// Interaction contract for a dialog model (applied by the DOM layer).
export const dialogBehavior = (model = {}) => {
  const dismissible = model.dismissible !== false;
  return {
    escape: dismissible,
    backdropDismiss: dismissible,
    restoreFocus: true,
    preventBackgroundInteraction: true
  };
};

// One dialog at a time: while one is open, a second (possibly propagated)
// failure must not stack another.
export const shouldOpenDialog = ({ open = false } = {}) => !open;

// --- DOM layer (lazy: never touches the document at module scope) ----------

// Outside a browser (node --test) there is no document: the DOM layer
// degrades to "nothing was presented" instead of throwing.
const hasDom = () => typeof document !== 'undefined';
const dialogElement = () => (hasDom() ? document.getElementById('notify-dialog') : null);
const toastRegion = () => (hasDom() ? document.getElementById('toast-region') : null);

let activeDialogKey = null;
let restoreFocusTo = null;
let wired = false;

// Wire dialog interactions once, on first use.
const wireDialog = () => {
  if (wired) return;
  const element = dialogElement();
  if (!element) return;
  wired = true;

  // Backdrop click dismisses (coordinates outside the dialog box); clicks
  // inside the card — including its padding — never dismiss it.
  element.addEventListener('click', (event) => {
    if (event.target !== element) return;
    const behavior = dialogBehavior({ dismissible: element.dataset.dismissible !== 'false' });
    if (!behavior.backdropDismiss) return;
    const rect = element.getBoundingClientRect();
    const inside = event.clientX >= rect.left && event.clientX <= rect.right &&
      event.clientY >= rect.top && event.clientY <= rect.bottom;
    if (inside) return;
    element.close();
  });

  // Escape: allowed for ordinary errors, blocked when marked critical.
  element.addEventListener('cancel', (event) => {
    event.preventDefault();
    if (element.dataset.dismissible === 'false') return;
    element.close();
  });

  // After close, hand focus back to whatever opened the dialog.
  element.addEventListener('close', () => {
    activeDialogKey = null;
    const target = restoreFocusTo;
    restoreFocusTo = null;
    if (target && target.isConnected) target.focus();
  });
};

// Open (or decline to open) the shared error dialog. Returns true only when
// a dialog was actually shown, so callers can remember that they notified.
export const openErrorDialog = (model, { key = null, retry = null } = {}) => {
  if (!model) return false;
  const element = dialogElement();
  if (!element) return false;
  if (!shouldOpenDialog({ open: element.open })) return false;
  const titleEl = element.querySelector('#notify-title');
  const messageEl = element.querySelector('#notify-message');
  const iconEl = element.querySelector('[data-notify-icon]');
  const actionsEl = element.querySelector('[data-notify-actions]');
  if (!titleEl || !messageEl || !actionsEl) return false;

  wireDialog();
  titleEl.textContent = model.title;
  messageEl.textContent = model.message;
  if (iconEl) iconEl.innerHTML = icon(model.icon || 'triangle-alert');
  element.dataset.dismissible = dialogBehavior(model).escape ? 'true' : 'false';

  actionsEl.replaceChildren();
  for (const action of dialogActions(model, { retry })) {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = action.variant === 'primary' ? 'glass-button notify-primary' : 'glass-button';
    button.dataset.notifyAction = action.id;
    button.textContent = action.label;
    button.addEventListener('click', () => {
      if (action.id === 'retry') {
        try { action.run(); } catch { /* the dialog closes either way */ }
      }
      element.close();
    });
    actionsEl.append(button);
  }

  restoreFocusTo = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  activeDialogKey = key;
  element.showModal();
  actionsEl.querySelector('[data-notify-action="dismiss"]')?.focus();
  return true;
};

export const showToast = (message, { tone = 'neutral', duration = 3600 } = {}) => {
  const region = toastRegion();
  if (!region || !message) return null;
  while (region.children.length >= 3) region.firstElementChild.remove();
  const toast = document.createElement('div');
  toast.className = 'toast';
  toast.dataset.tone = tone;
  toast.textContent = message;
  region.append(toast);
  const timer = setTimeout(() => toast.remove(), duration);
  toast.addEventListener('click', () => {
    clearTimeout(timer);
    toast.remove();
  });
  return toast;
};

// Main entry: plan the notification, then route it to the shared dialog,
// the toast region, or the caller's inline renderer.
// Returns which display was used: 'dialog' | 'duplicate' | 'toast' |
// 'inline' | 'none'.
export const notifyError = (source = {}, options = {}) => {
  const plan = planNotification({
    intent: options.intent || source.intent,
    category: options.category || source.category,
    status: source.status,
    code: source.code,
    kind: source.kind,
    name: source.name,
    cancelled: source.cancelled,
    context: options.context,
    serverMessage: options.serverMessage ?? source.message ?? source.error,
    serverMessageUsable: options.serverMessageUsable,
    title: options.title,
    message: options.message,
    retryable: options.retryable,
    silent: options.silent
  });
  if (plan.display === 'dialog') {
    if (!dialogElement()) {
      // No dialog markup (or no DOM at all): never swallow the message —
      // degrade to the non-blocking toast, or to nothing outside a browser.
      if (!toastRegion()) return 'none';
      showToast(plan.model.message, { tone: 'error' });
      return 'toast';
    }
    const shown = openErrorDialog(plan.model, { key: options.key || plan.model.key, retry: options.retry });
    return shown ? 'dialog' : 'duplicate';
  }
  if (plan.display === 'toast') {
    showToast(plan.model.message, { tone: plan.model.tone });
    return 'toast';
  }
  if (plan.display === 'inline') {
    if (typeof options.inline === 'function') {
      options.inline(plan.model);
      return 'inline';
    }
    showToast(plan.model.message, { tone: 'neutral' });
    return 'toast';
  }
  return 'none';
};

// Non-blocking success feedback. Never opens the dialog.
export const notifySuccess = (message, { silent = false } = {}) => {
  const plan = planNotification({ intent: INTENT.SUCCESS, message, silent });
  if (plan.display === 'toast') {
    showToast(plan.model.message, { tone: 'success' });
    return 'toast';
  }
  return 'none';
};
