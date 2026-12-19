// Settings → AI provider/model HTTP surface: GET /api/ai/health,
// GET /api/ai/models, and POST /api/ai/test (the composer's "Test model").
//
// The router is deliberately registry-driven: it knows NOTHING about Ollama,
// Google Gemini, Groq, or any future provider. It asks `resolveProvider(id)` for the
// request's registry entry and then calls whatever capability functions that
// entry carries:
//
//   entry.checkHealth({ model })  → { provider, model, status, code?, message?, ... }
//   entry.listModels({ refresh }) → { status, code?, message?, models, count, modelsParsed, ... }
//   entry.generator | entry.client  → one REAL generation for POST /test
//
// Adding a provider later means adding one registry entry (server.mjs) — no
// change here. Three rules hold for every response:
//   1. API keys never appear in a body; a cloud entry only ever reports the
//      BOOLEAN `keyConfigured`.
//   2. Nothing is ever reported as reachable/listable unless the underlying
//      probe actually answered — an offline or restricted provider is returned
//      with its classified code and a 503, never as a hollow success.
//   3. POST /test is a REAL request to the REAL configured provider, run only
//      when the user asks for it. It shares nothing with the chat path: no
//      conversation, no history, no memory, no research — and a failure is
//      reported honestly (classified code) instead of being retried against a
//      different model or provider.
import express from 'express';
import { resolveRequestedModel } from './aiProviders.mjs';

const REFRESH_VALUES = new Set(['1', 'true', 'yes']);
const wantsRefresh = (value) => REFRESH_VALUES.has(String(value ?? '').trim().toLowerCase());

// Fixed, safe copy for responses this module authors itself. It never echoes
// upstream text, so it is always safe to show in the settings dialog.
const DISCOVERY_UNSUPPORTED = (label) =>
  `WHYspace can’t read a model list for ${label}. Pick another provider to browse models.`;
const DISCOVERY_FAILED = (label) =>
  `WHYspace couldn’t read the model list for ${label}. Try again in a moment.`;

// What the model list MEANS for each provider/location — shown next to the
// picker so a user can tell an installed model from a hosted one, and never
// overstates cloud availability (a listing is what the PROVIDER publishes,
// not what this account is entitled to use; only a real request proves that).
export const MODEL_LOCATION = Object.freeze({ LOCAL: 'local', CLOUD: 'cloud' });
// Cloud hosts are named per provider so the privacy wording stays truthful:
// Gemini models live on Google's cloud, Groq models on Groq's cloud.
const CLOUD_HOSTS = Object.freeze({
  gemini: 'Google Gemini',
  groq: 'Groq'
});
export const modelLocationNote = (location, providerId = '') => {
  if (location === MODEL_LOCATION.LOCAL) {
    return 'Installed on this computer and listed by your running Ollama instance.';
  }
  if (location === MODEL_LOCATION.CLOUD) {
    const host = CLOUD_HOSTS[providerId] || 'the cloud provider';
    return `Hosted by ${host}. Appearing here means ${host} lists the model — your account can use it only if a request succeeds.`;
  }
  return '';
};

export const createAiRouter = ({ resolveProvider, limit = null, gate = null, classifyError = null }) => {
  const router = express.Router();

  // Connection status for whichever provider the caller asks about. The
  // optional `model` (the user's per-provider selection) is validated with the
  // SAME pattern used for generation: an invalid name is reported as an
  // unavailable model (503 + AI_MODEL_INVALID) and is never quietly swapped
  // for the configured default.
  router.get('/health', async (request, response) => {
    const selection = resolveProvider(request.query?.provider);
    const requestedModel = String(request.query?.model ?? '').trim();
    const modelResult = resolveRequestedModel(requestedModel, selection.model);
    if (!modelResult.ok) {
      return response.status(503).json({
        providerId: selection.id,
        provider: selection.label,
        status: 'OFFLINE',
        code: modelResult.code,
        message: modelResult.error
      });
    }
    const model = modelResult.model;

    if (typeof selection.checkHealth === 'function') {
      const health = await selection.checkHealth({ model });
      return response.status(health.status === 'ONLINE' ? 200 : 503).json({ providerId: selection.id, ...health });
    }
    if (selection.localProvider) {
      const health = await selection.localProvider.healthCheck({ model });
      return response.status(health.status === 'ONLINE' ? 200 : 503).json({ providerId: selection.id, ...health });
    }
    const health = selection.client
      ? { provider: selection.label, model, status: 'ONLINE' }
      : {
          provider: selection.label,
          model,
          status: 'OFFLINE',
          code: 'AI_PROVIDER_NOT_CONFIGURED',
          message: selection.keyEnv
            ? `Add ${selection.keyEnv} to .env to use ${selection.label}.`
            : `Set the API key for the explicitly selected ${selection.label} provider.`
        };
    return response.status(health.status === 'ONLINE' ? 200 : 503).json({ providerId: selection.id, ...health });
  });

  // Model discovery for the picker. `refresh=1` bypasses the lister's cache;
  // every other call is served from cache, so opening Settings repeatedly (or
  // a 402/401/429 answer) cannot hammer an upstream endpoint. Failures come
  // back as 503 with their classified code — a provider that could not be
  // listed is NEVER reported as an empty, healthy list.
  router.get('/models', async (request, response) => {
    const selection = resolveProvider(request.query?.provider);
    const refresh = wantsRefresh(request.query?.refresh);
    const base = {
      providerId: selection.id,
      providerLabel: selection.label,
      defaultModel: selection.model,
      location: selection.location || null,
      discovery: typeof selection.listModels === 'function' ? 'SUPPORTED' : 'UNSUPPORTED'
    };

    if (typeof selection.listModels !== 'function') {
      return response.status(selection.configured ? 200 : 503).json({
        ...base,
        status: selection.configured ? 'ONLINE' : 'OFFLINE',
        code: 'AI_MODEL_DISCOVERY_UNSUPPORTED',
        message: DISCOVERY_UNSUPPORTED(selection.label),
        models: [],
        count: 0,
        modelsParsed: false
      });
    }

    let listing;
    try {
      listing = await selection.listModels({ refresh });
    } catch {
      // A lister that throws still must not take the settings dialog down.
      listing = {
        status: 'OFFLINE',
        code: 'AI_PROVIDER_UNAVAILABLE',
        message: DISCOVERY_FAILED(selection.label),
        models: [],
        count: 0,
        modelsParsed: false
      };
    }

    const models = Array.isArray(listing.models) ? listing.models : [];
    const payload = {
      ...base,
      ...listing,
      models,
      count: models.length,
      ...(listing.status === 'ONLINE' && base.location
        ? { note: modelLocationNote(base.location, selection.id) }
        : {})
    };
    return response.status(payload.status === 'ONLINE' ? 200 : 503).json(payload);
  });

  // Explicit, user-initiated "Test model": ONE real generation against the
  // REAL configured provider, used by the composer's model selector. It is
  // deliberately separate from /api/generate — no conversation, no history,
  // no memory, no research, no streaming — so a test can never pollute a
  // chat and a chat can never be mistaken for a test.
  //
  // Honesty rules (mirrors the rest of this router):
  //   * the model the caller names is the model that runs; an invalid name
  //     is a 400 AI_MODEL_INVALID and is NEVER swapped for the default,
  //   * an unconfigured provider is a 503 AI_PROVIDER_NOT_CONFIGURED naming
  //     the env var — never a silent switch to another provider,
  //   * a provider failure comes back with its CLASSIFIED code (auth failed,
  //     rate limited, offline…) via the injected `classifyError`, never as a
  //     fake success and never with upstream text or secrets.
  const TEST_PROMPT_MAX = 600;
  const DEFAULT_TEST_PROMPT = 'Explain the difference between mass and weight in simple terms.';

  router.post('/test', async (request, response) => {
    const clientKey = request.ip || request.socket.remoteAddress || 'unknown';

    // Same window-limiter shape as the other routes: `limit(key)` answers
    // { allowed, retryAfterSeconds }. A test call is a real upstream request,
    // so it gets its own allowance instead of riding on chat's.
    if (typeof limit === 'function') {
      const allowance = limit(clientKey);
      if (!allowance?.allowed) {
        response.set('Retry-After', String(allowance?.retryAfterSeconds ?? 60));
        return response.status(429).json({
          ok: false,
          code: 'AI_RATE_LIMITED',
          message: 'Too many model tests right now. Please wait a moment and try again.'
        });
      }
    }

    const selection = resolveProvider(request.body?.provider);

    // Retry cooldown: if this provider just asked for a wait, refuse early
    // with the SAME classified code and the remaining seconds.
    if (typeof gate === 'function') {
      const gateState = gate(selection.id);
      if (gateState?.blocked) {
        response.set('Retry-After', String(gateState.retryAfter));
        return response.status(429).json({
          ok: false,
          code: gateState.code || 'AI_RATE_LIMITED',
          message: `${selection.label} asked for a short wait before the next request. Try again in ${gateState.retryAfter}s.`,
          retryAfter: gateState.retryAfter
        });
      }
    }

    // WHICH MODEL — the same one strict rule as /api/generate: empty means
    // "the provider's configured default", invalid is rejected outright.
    const requestedModel = String(request.body?.model ?? '').trim();
    const modelResult = resolveRequestedModel(requestedModel, selection.model);
    if (!modelResult.ok) {
      return response.status(400).json({ ok: false, code: modelResult.code, message: modelResult.error });
    }
    const model = modelResult.model;

    // The prompt is optional: with none, the documented sample question is
    // used so "Test model" is one click. It is bounded like a chat prompt.
    const prompt = String(request.body?.prompt ?? '').trim() || DEFAULT_TEST_PROMPT;
    if (prompt.length > TEST_PROMPT_MAX) {
      return response.status(400).json({
        ok: false,
        code: 'AI_PROMPT_INVALID',
        message: `Please enter a test prompt of up to ${TEST_PROMPT_MAX} characters.`
      });
    }

    // Honest availability: no generation path means this provider cannot be
    // tested. It is never routed anywhere else.
    const generator = selection.generator;
    const client = selection.client;
    if (!generator && !client) {
      return response.status(503).json({
        ok: false,
        code: 'AI_PROVIDER_NOT_CONFIGURED',
        message: selection.keyEnv
          ? `No ${selection.keyEnv} is configured. Add it to .env, then restart WHYspace.`
          : `${selection.label} is not available on this server.`
      });
    }

    const abortController = new AbortController();
    const abortOnDisconnect = () => abortController.abort();
    request.once('aborted', abortOnDisconnect);
    response.once('close', () => { if (!response.writableEnded) abortController.abort(); });

    const startedAt = performance.now();
    try {
      let text = '';
      if (generator) {
        // Native generate() interface (Ollama, Gemini) — the exact call
        // /api/generate uses, minus system prompt, memory and research.
        const result = await generator.generate(
          [{ role: 'user', content: prompt }],
          { signal: abortController.signal, model }
        );
        text = String(result?.text ?? '');
      } else if (selection.apiStyle === 'responses') {
        const result = await client.responses.create(
          { model, input: prompt },
          { signal: abortController.signal }
        );
        text = String(result?.output_text ?? '');
      } else {
        // OpenAI-compatible chat completions (Groq and friends).
        const result = await client.chat.completions.create(
          { model, messages: [{ role: 'user', content: prompt }] },
          { signal: abortController.signal }
        );
        text = String(result?.choices?.[0]?.message?.content ?? '');
      }

      if (!text.trim()) {
        const error = new Error('The model returned an empty response.');
        error.code = 'AI_EMPTY_RESPONSE';
        throw error;
      }

      return response.json({
        ok: true,
        providerId: selection.id,
        provider: selection.label,
        model,
        // A short, honest excerpt of what THIS model actually answered —
        // proof the request really ran. Never truncated mid-claim silently:
        // the flag tells the UI the rest exists.
        reply: text.length > 600 ? `${text.slice(0, 600)}…` : text,
        truncated: text.length > 600,
        durationMs: Math.round(performance.now() - startedAt)
      });
    } catch (error) {
      // The client hung up mid-test: there is nobody left to answer.
      if (abortController.signal.aborted && (response.destroyed || request.aborted)) return;

      // An empty reply is reported as itself — BEFORE classification, so the
      // honest "this model said nothing" copy survives the shared mappers.
      if (error?.code === 'AI_EMPTY_RESPONSE') {
        return response.status(502).json({
          ok: false,
          code: 'AI_EMPTY_RESPONSE',
          message: `${selection.label} returned an empty response for "${model}". Try again or pick another model.`
        });
      }

      // Classified copy only: raw upstream messages (and any secret they may
      // carry) stay server-side. `classifyError` is injected by server.mjs so
      // the same Gemini/Groq/Ollama mapping used by /api/generate applies.
      const mapped = typeof classifyError === 'function'
        ? classifyError(error, { provider: selection.id, model, label: selection.label })
        : null;
      const status = Number(mapped?.status) || 502;
      const code = mapped?.code || 'AI_PROVIDER_UNAVAILABLE';
      const message = mapped?.message
        || `${selection.label} could not run the test. Try again in a moment.`;
      if (mapped?.retryAfter) response.set('Retry-After', String(mapped.retryAfter));
      return response.status(status).json({ ok: false, code, message, ...(mapped?.retryAfter ? { retryAfter: mapped.retryAfter } : {}) });
    } finally {
      request.off?.('aborted', abortOnDisconnect);
    }
  });

  return router;
};
