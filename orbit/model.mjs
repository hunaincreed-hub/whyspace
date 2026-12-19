// Orbit Agents — WHICH model Orbit runs on, and how it reaches it.
//
// Orbit has exactly two AI call sites:
//   1. the PLANNER, inside the server process (server.mjs -> createOrbitRouter);
//   2. the REPORT WRITER + health gate, inside the worker process (worker.mjs).
// Both go through THIS module, which pins them to one exact model id and
// adapts the existing Groq integration (server/groq.mjs) to the two shapes
// Orbit already expects: { generate, generateStream, healthCheck }.
//
// This is deliberately NOT a provider: no key handling, no fetch/headers, no
// retry policy. Config, client, health probing, and error classification are
// the SAME readGroqConfig()/createGroqClient()/createGroqHealthChecker()/
// toGroqProviderError() normal Chat uses (the client is built with
// maxRetries: 0 — no invisible SDK-level retries; the ONLY retries Orbit
// has are the executor's explicit, bounded, event-visible ones: the health
// gate, and a rate-limit wait that re-asks for the same draft). When Groq
// is not configured this module returns `null` (planner) or throws the
// existing classified provider error (worker). Orbit NEVER silently falls
// back to Ollama, Qwen, Gemini, or any other model — a Groq failure is
// reported as a Groq failure.
//
// Why Groq: the original pin was Google's `gemma-4-31b-it`, but Google's
// free tier flapped between 503 (high demand), 429 (token quota on
// report-sized payloads) and 404 faster than a full report could finish, so
// the pin moved to `openai/gpt-oss-20b` by explicit decision. The RULE is
// unchanged: one exact model id, no fallback, honest failures.

import { AIProviderError } from '../server/aiProvider.mjs';
import {
  GROQ_API_KEY_ENV,
  createGroqClient,
  createGroqHealthChecker,
  readGroqConfig,
  toGroqProviderError
} from '../server/groq.mjs';

// The exact model Orbit uses. A constant on purpose: it is not read from the
// environment, so a stray GROQ_MODEL (which belongs to normal Chat) can
// never re-route Orbit, and no other model id can be substituted silently.
export const ORBIT_MODEL_ID = 'openai/gpt-oss-20b';
export const ORBIT_PROVIDER_ID = 'groq';
export const ORBIT_PROVIDER_LABEL = 'Groq';
export const ORBIT_KEY_ENV = GROQ_API_KEY_ENV;

// Output budget for EVERY Orbit generation, sent explicitly on the wire.
// Groq's DEFAULT for this model is 2048 completion tokens, and gpt-oss-20b
// REASONS before it writes: reproduced live 2026-12-18 with a
// production-shaped report request — HTTP 200, finish_reason=length,
// completion_tokens=2048, reasoning_tokens=2046, content="" — the entire
// budget consumed by reasoning, zero report text, which Orbit honestly
// reported as "The model returned an empty response." at the writing stage
// (two real tasks died this way). An explicit budget lets reasoning and the
// report itself both fit (verified live: 5849 completion tokens with
// max=6000). It is a CEILING, not a reservation: Groq meters tokens
// actually used, so a short reply costs the same — 8192 ≈ observed
// reasoning (≤ ~4k) + a long three-section report (≤ ~4k) with headroom.
export const ORBIT_MAX_COMPLETION_TOKENS = 8192;

// An empty completion is an honest failure, but the REASON must be visible:
// finish=length means the model spent its whole output budget on internal
// reasoning (the 2048-default failure above), which needs to say so instead
// of the generic message — a user can then tell "provider gave me nothing"
// from "the budget starved the report".
const emptyCompletionError = (finishReason) => new Error(
  finishReason === 'length'
    ? 'The model used its entire output budget on internal reasoning and returned no report text.'
    : 'The model returned an empty response.'
);

// Absolute ceiling for a single Orbit generation. This keeps the meaning
// ORBIT_AI_TIMEOUT_MS always had (the whole report run, not a per-chunk
// idle window) — reports are long-form and run in the worker, not inside a
// waiting HTTP request.
export const orbitTimeoutMs = (env = process.env) => Number(env.ORBIT_AI_TIMEOUT_MS) || 900_000;

// Build Orbit's provider, or return null when Groq is not configured.
// Never throws for a missing key: the caller decides how to report it
// (planner -> honest fallback plan, worker -> honest failing health gate).
// `client`/`healthChecker` exist for tests (hermetic, no network); every
// real caller uses the shared Groq client + health checker from server/groq.mjs.
export const createOrbitModel = ({ env = process.env, timeout, client = null, healthChecker = null } = {}) => {
  const config = readGroqConfig(env);
  if (!config.configured) return null;
  const groq = client ?? createGroqClient(config, { timeout: timeout ?? orbitTimeoutMs(env) });
  const checkHealth = healthChecker ?? createGroqHealthChecker();

  // generate(messages, options) -> { text, ... }: the planner's non-streaming
  // contract. The model id is forced on every call, so a caller can never
  // accidentally omit it. Groq is OpenAI-compatible, so system/user messages
  // pass through exactly as Orbit formats them — no role rewriting.
  const generate = async (messages, { signal } = {}) => {
    const startedAt = Date.now();
    let completion;
    try {
      completion = await groq.chat.completions.create(
        { model: ORBIT_MODEL_ID, messages, max_completion_tokens: ORBIT_MAX_COMPLETION_TOKENS },
        signal ? { signal } : undefined
      );
    } catch (error) {
      throw toGroqProviderError(error);
    }
    const choice = completion?.choices?.[0];
    const text = String(choice?.message?.content ?? '');
    if (!text.trim()) throw emptyCompletionError(choice?.finish_reason);
    return {
      text,
      provider: ORBIT_PROVIDER_LABEL,
      model: ORBIT_MODEL_ID,
      streaming: false,
      metrics: { backendMs: Date.now() - startedAt }
    };
  };

  // The worker's streaming contract, same shape the Gemini adapter had:
  // an async iterable of text pieces plus a finalPayload getter that only
  // exists once the stream drained. Only `delta.content` is forwarded —
  // Groq's reasoning deltas (and empty keep-alive chunks) are internal
  // plumbing, never report text, the same rule Gemini's `thought` parts
  // follow. Stream errors reject mid-iteration so a failed run can never be
  // saved as a completed report.
  const generateStream = (messages, { signal, onChunk = null } = {}) => {
    const state = { finalPayload: null };
    const iterator = (async function* () {
      const startedAt = Date.now();
      let stream;
      try {
        stream = await groq.chat.completions.create(
          { model: ORBIT_MODEL_ID, messages, stream: true, max_completion_tokens: ORBIT_MAX_COMPLETION_TOKENS },
          signal ? { signal } : undefined
        );
      } catch (error) {
        throw toGroqProviderError(error);
      }
      let text = '';
      let finishReason = null;
      try {
        for await (const part of stream) {
          const choice = part?.choices?.[0];
          if (choice?.finish_reason) finishReason = choice.finish_reason;
          const piece = choice?.delta?.content;
          if (!piece) continue;
          text += piece;
          onChunk?.();
          yield piece;
        }
      } catch (error) {
        throw toGroqProviderError(error);
      }
      if (!text.trim()) throw emptyCompletionError(finishReason);
      state.finalPayload = {
        text,
        provider: ORBIT_PROVIDER_LABEL,
        model: ORBIT_MODEL_ID,
        streaming: true,
        metrics: { backendMs: Date.now() - startedAt }
      };
    })();

    return {
      [Symbol.asyncIterator]: () => iterator[Symbol.asyncIterator](),
      get finalPayload() { return state.finalPayload; }
    };
  };

  // Health in the shape Orbit's executor consumes. The shared checker's
  // verdict passes through, with ONE honest downgrade: an ONLINE /models
  // listing that does not contain the pinned model is NOT a usable provider,
  // and the executor must hear "offline" instead of burning a whole research
  // run on a request that can only 404.
  const healthCheck = async ({ model = ORBIT_MODEL_ID } = {}) => {
    const verdict = await checkHealth(config, { model });
    if (verdict?.status === 'ONLINE' && verdict.modelAvailable === false) {
      return {
        ...verdict,
        status: 'OFFLINE',
        code: 'GROQ_MODEL_NOT_FOUND',
        message: `Groq doesn’t offer ${model} on this key.`
      };
    }
    return verdict;
  };

  return { name: ORBIT_PROVIDER_LABEL, model: ORBIT_MODEL_ID, generate, generateStream, healthCheck };
};

// The classified error every Orbit path reports when Groq is absent.
export const orbitNotConfiguredError = () => new AIProviderError(
  'AI_PROVIDER_NOT_CONFIGURED',
  `No ${GROQ_API_KEY_ENV} is configured. Add it to .env, then restart WHYspace. Orbit will not fall back to another model.`,
  503
);

// generate(messages, options) -> { text, ... }: the planner's non-streaming
// contract. The model id is forced on every call, so a caller can never
// accidentally omit it.
export const orbitGenerate = (provider) => async (messages, options = {}) => {
  if (!provider) throw orbitNotConfiguredError();
  return provider.generate(messages, { ...options, model: ORBIT_MODEL_ID });
};

// The worker's contract: drain the stream to completion, then hand back the
// final payload. Draining is what makes finalPayload available; stream errors,
// timeouts, and empty output reject here so a failed run can never be saved
// as a completed report.
//
// Phase 10: every piece the provider yields is ALSO handed to options.onChunk
// as it arrives, in generation order, exactly once — that is the one change
// that turns Orbit's non-streaming usage of the streaming adapter into
// genuine end-to-end streaming. Pieces are forwarded between awaits, before
// finalPayload exists, so the caller can persist/render text while the model
// is still writing. Without an onChunk callback the behaviour is identical to
// before (drain, return final payload).
export const orbitStreamGenerate = (provider) => async (messages, options = {}) => {
  if (!provider) throw orbitNotConfiguredError();
  const { onChunk, ...rest } = options;
  const stream = provider.generateStream(messages, { ...rest, model: ORBIT_MODEL_ID });
  for await (const piece of stream) {
    if (piece && typeof onChunk === 'function') onChunk(piece);
  }
  const result = stream.finalPayload;
  if (!result?.text) throw new Error('The model returned an empty streamed report.');
  return result;
};

// Health in the shape Orbit's executor already consumes: { status, code? }.
// The provider's own verdict is passed through untouched — an unreachable
// Groq reports its own code, and an unconfigured Groq is OFFLINE with the
// env var that would fix it. Nothing here ever reports ONLINE for a provider
// that is not there.
export const orbitHealthCheck = (provider) => async () => {
  if (!provider) {
    return {
      status: 'OFFLINE',
      code: 'AI_PROVIDER_NOT_CONFIGURED',
      provider: ORBIT_PROVIDER_LABEL,
      model: ORBIT_MODEL_ID,
      keyConfigured: false,
      keyEnv: GROQ_API_KEY_ENV
    };
  }
  return provider.healthCheck({ model: ORBIT_MODEL_ID });
};
