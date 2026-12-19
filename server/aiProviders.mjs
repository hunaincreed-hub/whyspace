// Provider resolution and local model discovery for WHYspace.
//
// This module answers three questions, and nothing else:
//   1. WHICH provider should serve a request? (resolveRequestedProvider)
//   2. WHICH model should use it, and is that name safe to send upstream?
//      (resolveRequestedModel)
//   3. HOW is the local provider listed and configured?
//      (createLocalModelLister)
//
// Cloud providers live in their own dedicated modules — server/gemini.mjs
// (Google Gemini) and server/groq.mjs (Groq) — each owning its key
// configuration, model listing, health probe, and error classification.
//
// It is deliberately I/O-free and DOM-free so `node --test` can cover it.
// No API key is read here at all: the local provider needs none, and the
// cloud providers read their own env vars in their own modules. Nothing in
// this module can log, place in an error message, or return a secret.

// Provider ids the chat UI may select. The local provider is always first
// and needs no cloud key — never make cloud connectivity a requirement for
// local operation.
export const SELECTABLE_PROVIDERS = Object.freeze(['ollama', 'gemini', 'groq']);

const normalize = (value) => String(value ?? '').trim().toLowerCase();

// Pick the provider id for ONE request. The client may name a provider; the
// allowlist is enforced here (never trust browser input verbatim). An absent
// or unknown value falls back to the caller's default — never to whichever
// provider happens to work: there is no silent fallback on failure anywhere
// in this architecture.
export const resolveRequestedProvider = (requested, fallback, allowlist = SELECTABLE_PROVIDERS) => {
  const allowed = Array.isArray(allowlist) && allowlist.length ? allowlist : [...SELECTABLE_PROVIDERS];
  const wanted = normalize(requested);
  if (wanted && allowed.includes(wanted)) return wanted;
  const base = normalize(fallback);
  if (base && allowed.includes(base)) return base;
  return allowed.includes('ollama') ? 'ollama' : allowed[0];
};

// Model names travel from the browser to an upstream API, so they are
// validated HERE — one strict pattern, one length cap, nothing else accepted.
// An empty request means "use this provider's configured default" (a client
// that has no selection yet, not a failure). An INVALID name is rejected
// outright: it is never quietly replaced with another model, because silently
// swapping the model under a user is exactly what this feature must not do.
export const MODEL_NAME_MAX = 120;
const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\-/:@]*$/;

export const resolveRequestedModel = (requested, fallback) => {
  const wanted = String(requested ?? '').trim();
  if (!wanted) {
    const configured = String(fallback ?? '').trim();
    return configured
      ? { ok: true, model: configured, explicit: false }
      : { ok: false, code: 'AI_MODEL_INVALID', error: 'No AI model is configured for this provider.' };
  }
  if (wanted.length > MODEL_NAME_MAX || !MODEL_NAME_PATTERN.test(wanted)) {
    return {
      ok: false,
      code: 'AI_MODEL_INVALID',
      error: 'That model name isn’t valid. Choose a model from the list, then try again.'
    };
  }
  return { ok: true, model: wanted, explicit: true };
};

// --- Model discovery --------------------------------------------------------
// The local provider lists via GET /api/tags. Only fields the UI needs cross
// the boundary; nothing here ever includes a key.
const toModelEntry = (entry) => {
  const name = String(entry?.name || entry?.model || '').trim();
  if (!name) return null;
  const size = Number(entry?.size);
  const details = entry?.details && typeof entry.details === 'object' ? entry.details : {};
  const modifiedAt = typeof entry.modified_at === 'string' ? entry.modified_at : null;
  const parameterSize = String(details.parameter_size || '').trim() || null;
  const quantization = String(details.quantization_level || '').trim() || null;
  const capabilities = Array.isArray(entry.capabilities) ? entry.capabilities.map(String).filter(Boolean).slice(0, 8) : [];
  return {
    name,
    size: Number.isFinite(size) && size > 0 ? size : null,
    modifiedAt,
    parameterSize,
    quantization,
    capabilities
  };
};

const sortModels = (models) => [...models].sort((a, b) => a.name.localeCompare(b.name));
const countOf = (models) => models.length;

// Local model discovery: GET <OLLAMA_BASE_URL>/api/tags. Loopback, free, no
// auth — but still cached so hammering Refresh cannot spam the daemon, with
// failures cached for a shorter window so "start Ollama" self-corrects.
export const createLocalModelLister = ({
  baseUrl = 'http://127.0.0.1:11434',
  ttlMs = 15_000,
  failureTtlMs = 5_000,
  timeoutMs = 5_000,
  fetchImpl = null,
  now = Date.now
} = {}) => {
  let cached = null;
  const url = `${String(baseUrl).replace(/\/$/, '')}/api/tags`;

  return async ({ refresh = false } = {}) => {
    if (!refresh && cached && now() - cached.at < (cached.ok ? ttlMs : failureTtlMs)) return cached.payload;

    const doFetch = fetchImpl || globalThis.fetch;
    let payload;
    let ok = false;
    try {
      const response = await doFetch(url, { method: 'GET', signal: AbortSignal.timeout(timeoutMs) });
      if (!response.ok) {
        payload = {
          status: 'OFFLINE',
          code: 'OLLAMA_OFFLINE',
          message: 'Couldn’t read the installed model list. Check that Ollama is running.',
          models: [],
          count: 0,
          modelsParsed: false
        };
      } else {
        let parsed = null;
        try {
          parsed = await response.json();
        } catch {
          parsed = null;
        }
        const models = Array.isArray(parsed?.models)
          ? sortModels(parsed.models.map(toModelEntry).filter(Boolean))
          : [];
        payload = { status: 'ONLINE', models, count: countOf(models), modelsParsed: Array.isArray(parsed?.models) };
        ok = true;
      }
    } catch {
      payload = {
        status: 'OFFLINE',
        code: 'OLLAMA_OFFLINE',
        message: 'Local Ollama isn’t running. Start Ollama to see your installed models.',
        models: [],
        count: 0,
        modelsParsed: false
      };
    }

    cached = { at: now(), payload, ok };
    return payload;
  };
};
