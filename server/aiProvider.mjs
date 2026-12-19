// Classified provider failure. `meta` carries ONLY sanitized scalar timing
// and identity fields captured from the upstream response (retryAfterSec,
// upstreamType/Code/Reason, requestId, remaining*/reset* counters) — it is
// the hand-off from a mapper to the diagnostics logger and the retry gate.
// It never holds raw headers, bodies, keys, or conversation content; the
// diagnostics module re-whitelists every field before anything is logged.
import { httpRequest } from './httpTransport.mjs';

export class AIProviderError extends Error {
  constructor(code, message, status = 502, meta = null) {
    super(message);
    this.name = 'AIProviderError';
    this.code = code;
    this.status = status;
    this.meta = meta && typeof meta === 'object' ? meta : null;
  }
}

// --- Provider retry/identity helpers ---------------------------------------

// Read ONE named header, case-insensitively, from the three shapes upstream
// errors carry: a fetch Headers instance, a plain object (OpenAI-SDK
// APIError.headers), or an array of [name, value] pairs. Returns the trimmed
// string or null. Only the caller's NAMED header is ever touched — the
// header bag itself is never copied anywhere.
export const readHeaderValue = (headers, name) => {
  if (!headers || typeof headers !== 'object') return null;
  const wanted = String(name).toLowerCase();
  if (typeof headers.get === 'function') {
    try {
      const value = headers.get(wanted);
      return typeof value === 'string' && value.trim() ? value.trim() : null;
    } catch {
      return null;
    }
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) {
      if (Array.isArray(pair) && String(pair[0]).toLowerCase() === wanted) {
        const value = String(pair[1] ?? '').trim();
        if (value) return value;
      }
    }
    return null;
  }
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) {
      const value = String(headers[key] ?? '').trim();
      if (value) return value;
    }
  }
  return null;
};

// Retry-After header → whole seconds. RFC 9110 defines two wire shapes
// (delta-seconds, HTTP-date); a bare number string is accepted too. The
// result is the CEIL of the wait so a client never under-waits, 0 means
// "immediately", and null means "no usable provider-supplied delay" —
// callers must NEVER invent a delay of their own (no synthetic defaults).
export const parseRetryAfterSeconds = (value) => {
  if (value === null || value === undefined || value === '') return null;
  const text = String(value).trim();
  const numeric = Number(text);
  if (Number.isFinite(numeric)) return numeric > 0 ? Math.ceil(numeric) : 0;
  const date = Date.parse(text);
  if (Number.isFinite(date)) {
    const seconds = (date - Date.now()) / 1000;
    return seconds > 0 ? Math.ceil(seconds) : 0;
  }
  return null;
};

// The prose form providers embed in the message BODY: "Please try again in
// 19.41s" (Groq) or "Please try again in 33s" (Google). Same contract as
// parseRetryAfterSeconds: ceil, 0, or null — never a guessed delay.
export const parseRetryAfterFromMessage = (message) => {
  const text = String(message || '');
  const match = /try again in\s+(\d+(?:\.\d+)?)\s*s/i.exec(text)
    || /retry(?:ing)? (?:after|in)\s+(\d+(?:\.\d+)?)\s*(?:s\b|seconds)/i.exec(text);
  if (!match) return null;
  const seconds = Number(match[1]);
  return Number.isFinite(seconds) ? (seconds > 0 ? Math.ceil(seconds) : 0) : null;
};

const createTimedRequest = async (fetchImpl, url, options, timeout) => {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), timeout);
  const abortRequest = () => controller.abort();
  options.signal?.addEventListener('abort', abortRequest, { once: true });
  try {
    return await fetchImpl(url, { ...options, signal: controller.signal });
  } catch (error) {
    if (controller.signal.aborted && !options.signal?.aborted) {
      throw new AIProviderError('OLLAMA_TIMEOUT', 'Local AI took too long to respond. Try again or reduce the prompt length.', 504);
    }
    if (options.signal?.aborted) {
      throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'The local AI request was cancelled.', 499);
    }
    throw new AIProviderError('OLLAMA_OFFLINE', 'Local AI is unavailable. Start Ollama and make sure it is listening on the configured endpoint.', 503);
  } finally {
    clearTimeout(timeoutId);
    options.signal?.removeEventListener('abort', abortRequest);
  }
};

const readJson = async (response) => {
  try {
    return await response.json();
  } catch {
    throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama returned an invalid response. Check the local Ollama service.', 502);
  }
};

const isModelMissing = (response, payload) => response.status === 404 || /model.+not found|pull model/i.test(String(payload?.error || ''));

const modelMissingError = (model) => new AIProviderError(
  'OLLAMA_MODEL_NOT_FOUND',
  `Model ${model} is not installed. Run: ollama pull ${model}`,
  503
);

export const createOllamaProvider = ({
  baseUrl = 'http://127.0.0.1:11434',
  model = 'qwen2.5:3b',
  // LIVE default transport: node:http with NO undici timeouts (see
  // server/httpTransport.mjs — undici's 300 s header timeout aborts any
  // request whose first response byte takes >300 s, which is any Ollama
  // prompt that prefills longer than ~300 s on CPU, and the abort was
  // misreported as OLLAMA_OFFLINE). Tests inject their own fetchImpl fakes.
  fetchImpl = httpRequest,
  timeout = 120_000,
  // Phase 5 reliability (two-phase stream timing, learned live): a STREAM is
  // governed by three timers —
  //   `startupTimeout`   time from send to the FIRST streamed byte. Ollama
  //                      emits nothing while it queues and prefills the
  //                      prompt (a large research prompt takes minutes on
  //                      CPU), so this allowance must cover that silence.
  //   `timeout`          INACTIVITY between chunks once streaming has begun;
  //                      reset on every chunk, so a slow-but-alive generation
  //                      is never killed mid-answer.
  //   `maxStreamDuration` absolute ceiling for the whole stream.
  // Non-stream generate() keeps the plain absolute `timeout`.
  startupTimeout = 600_000,
  maxStreamDuration = 900_000,
  healthTimeout = 4_000,
  numCtx = 8192,
  numPredict = 512,
  keepAlive = '10m'
} = {}) => {
  const endpoint = new URL(baseUrl);
  endpoint.pathname = endpoint.pathname.replace(/\/$/, '');
  const apiUrl = (path) => new URL(path, `${endpoint.href.replace(/\/$/, '')}/`);

  // The provider is constructed with ONE default model, but the user may pick
  // a different installed model per provider. An explicit `model` option
  // overrides the default for that single call; an invalid/absent override
  // falls back to the constructed default (server-side validation happens in
  // server/aiProviders.mjs before a request ever gets here). The chosen model
  // is always echoed back so callers can report what actually ran.
  const resolveModel = (override) => {
    const wanted = typeof override === 'string' ? override.trim() : '';
    return wanted || model;
  };

  const healthCheck = async ({ model: modelOverride } = {}) => {
    const useModel = resolveModel(modelOverride);
    try {
      const response = await createTimedRequest(fetchImpl, apiUrl('/api/tags'), { method: 'GET' }, healthTimeout);
      if (!response.ok) return { provider: 'Ollama', model: useModel, status: 'OFFLINE', code: 'OLLAMA_OFFLINE', message: 'Start Ollama and make sure it is listening on the configured endpoint.' };
      const payload = await readJson(response);
      const installed = Array.isArray(payload?.models) && payload.models.some((entry) => entry?.name === useModel || entry?.model === useModel);
      if (!installed) return { provider: 'Ollama', model: useModel, status: 'OFFLINE', code: 'OLLAMA_MODEL_NOT_FOUND', message: `Model ${useModel} is not installed. Run: ollama pull ${useModel}` };
      return { provider: 'Ollama', model: useModel, status: 'ONLINE' };
    } catch (error) {
      return { provider: 'Ollama', model: useModel, status: 'OFFLINE', code: error.code || 'OLLAMA_OFFLINE', message: error.message };
    }
  };

  const generate = async (messages, { signal, model: modelOverride } = {}) => {
    const useModel = resolveModel(modelOverride);
    const response = await createTimedRequest(fetchImpl, apiUrl('/api/chat'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: useModel,
        messages,
        stream: false,
        keep_alive: keepAlive,
        options: { num_ctx: numCtx, num_predict: numPredict }
      }),
      signal
    }, timeout);
    const payload = await readJson(response);
    if (isModelMissing(response, payload)) throw modelMissingError(useModel);
    if (!response.ok || payload?.error) {
      throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama could not generate a response. Check the local model and Ollama logs.', 502);
    }
    const text = payload?.message?.content?.trim();
    if (!text) throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama returned an empty response.', 502);
    return { text, model: useModel, provider: 'Ollama', streaming: false };
  };

  const generateStream = (messages, { signal, onChunk, onMetrics, model: modelOverride } = {}) => {
    const useModel = resolveModel(modelOverride);
    const state = { finalPayload: null };
    const iterator = (async function* () {
      const controller = new AbortController();
      // Two-phase timer: startup (send -> first byte, covers queue + CPU
      // prefill) then inactivity between chunks, plus an absolute ceiling —
      // see createOllamaProvider options.
      let streamTimer = null;
      let sawData = false;
      const armStreamTimer = (ms) => {
        if (streamTimer) clearTimeout(streamTimer);
        streamTimer = setTimeout(() => controller.abort(), ms);
      };
      armStreamTimer(startupTimeout);
      const ceilingTimer = setTimeout(() => controller.abort(), maxStreamDuration);
      const abortRequest = () => controller.abort();
      signal?.addEventListener('abort', abortRequest, { once: true });
      const requestStartedAt = performance.now();
      let responseHeadersAt = null;
      let firstByteAt = null;
      try {
        let response;
        try {
          response = await fetchImpl(apiUrl('/api/chat'), {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              model: useModel,
              messages,
              stream: true,
              keep_alive: keepAlive,
              options: { num_ctx: numCtx, num_predict: numPredict }
            }),
            signal: controller.signal
          });
          responseHeadersAt = performance.now();
          onMetrics?.({ ollamaRequestToHeadersMs: responseHeadersAt - requestStartedAt });
        } catch (error) {
          if (controller.signal.aborted && !signal?.aborted) {
            throw new AIProviderError('OLLAMA_TIMEOUT', 'Local AI took too long to respond. Try again or reduce the prompt length.', 504);
          }
          if (signal?.aborted) throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'The local AI request was cancelled.', 499);
          throw new AIProviderError('OLLAMA_OFFLINE', 'Local AI is unavailable. Start Ollama and make sure it is listening on the configured endpoint.', 503);
        }

        if (!response.ok) {
          const payload = await readJson(response).catch(() => ({}));
          if (isModelMissing(response, payload)) throw modelMissingError(useModel);
          throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama could not generate a response. Check the local model and Ollama logs.', 502);
        }

        const stream = response.body;
        if (!stream || typeof stream.getReader !== 'function') {
          throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama did not return a readable stream.', 502);
        }

        const reader = stream.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let accumulated = '';
        let modelMetrics = null;
        let modelFirstTokenAt = null;
        const consumeLine = (rawLine) => {
          const line = rawLine.trim();
          if (!line || line === 'data: [DONE]') return '';
          const raw = line.startsWith('data:') ? line.slice(5).trim() : line;
          if (!raw) return '';
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama returned an invalid streaming response.', 502);
          }
          if (data.done) {
            modelMetrics = {
              promptTokens: Number.isFinite(data.prompt_eval_count) ? data.prompt_eval_count : null,
              outputTokens: Number.isFinite(data.eval_count) ? data.eval_count : null,
              promptEvaluationMs: Number.isFinite(data.prompt_eval_duration) ? data.prompt_eval_duration / 1e6 : null,
              generationMs: Number.isFinite(data.eval_duration) ? data.eval_duration / 1e6 : null,
              modelTtftMs: modelFirstTokenAt === null ? null : modelFirstTokenAt - requestStartedAt,
              ollamaRequestToHeadersMs: responseHeadersAt === null ? null : responseHeadersAt - requestStartedAt,
              ollamaHeadersToFirstByteMs: responseHeadersAt === null || firstByteAt === null ? null : firstByteAt - responseHeadersAt,
              ollamaRequestToFirstByteMs: firstByteAt === null ? null : firstByteAt - requestStartedAt
            };
          }
          return typeof data?.message?.content === 'string' ? data.message.content : '';
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            // First bytes switch the timer from the startup allowance to the
            // per-chunk inactivity window; every later chunk re-arms it.
            if (!done && value) sawData = true;
            armStreamTimer(sawData ? timeout : startupTimeout);
            if (done) break;
            firstByteAt ??= performance.now();
            onMetrics?.({
              ollamaRequestToHeadersMs: responseHeadersAt === null ? null : responseHeadersAt - requestStartedAt,
              ollamaHeadersToFirstByteMs: responseHeadersAt === null ? null : firstByteAt - responseHeadersAt,
              ollamaRequestToFirstByteMs: firstByteAt - requestStartedAt
            });
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split(/\r?\n/);
            buffer = lines.pop() || '';
            for (const line of lines) {
              const text = consumeLine(line);
              if (!text) continue;
              modelFirstTokenAt ??= performance.now();
              onMetrics?.({
                ollamaRequestToFirstTokenMs: modelFirstTokenAt - requestStartedAt,
                ollamaHeadersToFirstTokenMs: responseHeadersAt === null ? null : modelFirstTokenAt - responseHeadersAt
              });
              accumulated += text;
              onChunk?.(text, accumulated);
              yield text;
            }
          }

          buffer += decoder.decode();
          if (buffer.trim()) {
            const text = consumeLine(buffer);
            if (text) {
              modelFirstTokenAt ??= performance.now();
              onMetrics?.({
                ollamaRequestToFirstTokenMs: modelFirstTokenAt - requestStartedAt,
                ollamaHeadersToFirstTokenMs: responseHeadersAt === null ? null : modelFirstTokenAt - responseHeadersAt
              });
              accumulated += text;
              onChunk?.(text, accumulated);
              yield text;
            }
          }

          if (controller.signal.aborted) {
            throw new AIProviderError('OLLAMA_TIMEOUT', 'Local AI took too long to respond. Try again or reduce the prompt length.', 504);
          }
          if (!accumulated.trim()) {
            throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'Ollama returned an empty response.', 502);
          }
          state.finalPayload = { text: accumulated, model: useModel, provider: 'Ollama', streaming: true, metrics: modelMetrics };
        } finally {
          reader.releaseLock();
        }
      } catch (error) {
        if (controller.signal.aborted && !signal?.aborted) {
          throw new AIProviderError('OLLAMA_TIMEOUT', 'Local AI took too long to respond. Try again or reduce the prompt length.', 504);
        }
        if (signal?.aborted) throw new AIProviderError('OLLAMA_GENERATION_ERROR', 'The local AI request was cancelled.', 499);
        throw error;
      } finally {
        if (streamTimer) clearTimeout(streamTimer);
        clearTimeout(ceilingTimer);
        signal?.removeEventListener('abort', abortRequest);
      }
    })();

    return {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      get finalPayload() {
        return state.finalPayload;
      }
    };
  };

  return { name: 'Ollama', model, baseUrl: endpoint.origin, generate, generateStream, healthCheck };
};