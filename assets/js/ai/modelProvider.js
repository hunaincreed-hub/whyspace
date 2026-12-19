// The provider ids WHYspace can actually select. This is the browser-side
// allowlist: anything not in it resolves to 'ollama' (local), so a stale or
// tampered stored value can never route messages to an unknown provider.
// It mirrors the server registry (server.mjs) — the server validates again
// on every request, so this list is defense in depth, not the only gate.
export const PROVIDER_IDS = Object.freeze(['ollama', 'gemini', 'groq']);

export class ModelProvider {
  // `provider` is the id of the AI provider the USER selected ('ollama' =
  // Local AI, 'gemini' = Google Gemini, 'groq' = Groq) and `model` is the
  // model the USER selected FOR THAT PROVIDER (empty = use the provider's
  // configured default). Both are sent with every request so the server
  // routes to exactly that provider and model — there is no silent fallback
  // in either direction. The API key itself never leaves the server.
  constructor({ model = 'qwen2.5:3b', provider = 'ollama', endpoint = '/api/generate', timeout = 150000, startupTimeout = 660000, maxDuration = 900000, shareMemoriesWithCloud = false } = {}) {
    this.model = model;
    this.provider = PROVIDER_IDS.includes(provider) ? provider : 'ollama';
    this.endpoint = endpoint;
    // Phase 5 reliability (two-phase stream timing): `startupTimeout` covers
    // send → first streamed chunk (server-side search plus CPU prefill can
    // legitimately take minutes and emit nothing meanwhile — Ollama also
    // holds its response headers until the first token, so nothing arrives
    // at all during prefill), `timeout` is the INACTIVITY window between
    // chunks — no data for this long means a dead connection — and
    // `maxDuration` is the absolute ceiling for the whole request. The
    // startup allowance exceeds the server's own 600 s startup window so the
    // server's CLASSIFIED error (timeout/offline) always reaches the user
    // before any browser-side abort. A slow but steadily generating model is
    // never aborted mid-answer; a genuinely stalled one still fails fast and
    // honestly.
    this.timeout = timeout;
    this.startupTimeout = startupTimeout;
    this.maxDuration = maxDuration;
    // Privacy consent (Phase 4.3): whether saved memories may accompany a
    // request to a CLOUD provider. Default OFF — the server ignores the flag
    // for local providers (memory context is always included there) and
    // requires it for cloud ones, so an unset value can never transmit
    // memories to the cloud.
    this.shareMemoriesWithCloud = shareMemoriesWithCloud === true;
    this.streamMetricsEnabled = new URLSearchParams(window.location.search).get('streamMetrics') === '1';
  }

  // Toggled in Settings ("Your memory" → share with cloud providers).
  // Returns the effective boolean so callers can echo the stored state.
  setMemorySharing(enabled) {
    this.shareMemoriesWithCloud = enabled === true;
    return this.shareMemoriesWithCloud;
  }

  setProvider(provider) {
    this.provider = PROVIDER_IDS.includes(provider) ? provider : 'ollama';
    return this.provider;
  }

  // Model selection is per provider and lives with the app (see
  // assets/js/ai/modelSelection.js); the server validates the name again on
  // every request and rejects an invalid one instead of substituting another
  // model. An empty string means "this provider's configured default".
  setModel(model) {
    this.model = String(model ?? '').trim();
    return this.model;
  }

  generateStream(messages, { signal, searchWeb = false, onResearchStatus, startedAt } = {}) {
    const state = { finalPayload: null, metrics: null };
    const iterator = (async function* () {
      const controller = new AbortController();
      // Two-phase timer (send -> first chunk uses the startup allowance;
      // afterwards the inactivity window applies) plus an absolute ceiling —
      // see the constructor.
      let streamTimer = window.setTimeout(() => controller.abort(), this.startupTimeout);
      let sawChunk = false;
      const armStreamTimer = (ms) => {
        window.clearTimeout(streamTimer);
        streamTimer = window.setTimeout(() => controller.abort(), ms);
      };
      const ceilingTimer = window.setTimeout(() => controller.abort(), this.maxDuration);
      const abortRequest = () => controller.abort();
      const requestStartedAt = performance.now();
      const metrics = {
        sendClickToFetchMs: Number.isFinite(startedAt) ? requestStartedAt - startedAt : null,
        frontendChunkCount: 0,
        frontendFirstChunkMs: null,
        browserFirstResponseByteMs: null,
        frontendTotalMs: null
      };
      state.metrics = metrics;
      const researchRequestId = crypto.randomUUID();
      let statusTimer = null;
      signal?.addEventListener('abort', abortRequest, { once: true });

      if (onResearchStatus) {
        statusTimer = window.setInterval(async () => {
          try {
            const statusResponse = await fetch(`/api/research-status/${researchRequestId}`, { signal: controller.signal });
            if (!statusResponse.ok) return;
            const statusPayload = await statusResponse.json();
            if (statusPayload.status === 'NOT_REQUIRED') {
              window.clearInterval(statusTimer);
              statusTimer = null;
              return;
            }
            const statuses = {
              SEARCHING_WEB: 'Searching the web…',
              REVIEWING_SOURCES: 'Reviewing sources…',
              WRITING_ANSWER: 'Writing answer…'
            };
            if (statuses[statusPayload.status]) onResearchStatus(statusPayload.status, statuses[statusPayload.status]);
          } catch {
            // Status polling is advisory; the main chat request remains authoritative.
          }
        }, 400);
      }

      try {
        // Server-sent failure frame: carry the classified code/status through
        // so the shared notification system can pick friendly copy
        // (401/402/404/429/5xx/network/timeout) without ever seeing raw
        // backend text — and never a secret.
        const failFrom = (payload) => {
          const failure = new Error(payload.error || 'WHYspace could not finish generating this response.');
          if (payload.code) failure.code = payload.code;
          if (payload.status) failure.status = payload.status;
          // Sanitized wait seconds the PROVIDER asked for (server relays
          // Retry-After as a number) — carried to the notification copy so
          // the user sees how long to wait. Never parsed from text.
          const retryAfter = Number(payload.retryAfter);
          if (Number.isFinite(retryAfter) && retryAfter >= 1) failure.retryAfter = Math.ceil(retryAfter);
          return failure;
        };
        const response = await fetch(this.endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ messages, provider: this.provider, model: this.model, searchWeb, researchRequestId, stream: true, streamMetrics: this.streamMetricsEnabled, shareMemoriesWithCloud: this.shareMemoriesWithCloud }),
          signal: controller.signal
        });
        metrics.browserResponseHeadersMs = performance.now() - requestStartedAt;
        // Headers arriving restart the startup allowance: from here the
        // server still needs time to search (if any) and prefill its prompt
        // before the first chunk appears.
        armStreamTimer(this.startupTimeout);

        if (!response.ok) {
          const payload = await response.json().catch(() => ({}));
          const error = new Error(payload.error || `WHYspace could not complete that request (server returned ${response.status}).`);
          // Provenance for the shared notification system: status + code say
          // WHAT happened; the message is only echoed when it is safe to show.
          error.status = response.status;
          if (payload.code) error.code = payload.code;
          const retryAfter = Number(payload.retryAfter);
          if (Number.isFinite(retryAfter) && retryAfter >= 1) error.retryAfter = Math.ceil(retryAfter);
          throw error;
        }
        // Real lifecycle signal: the server opened the response stream
        // (headers received) but no content has arrived yet — the response
        // is being prepared. Advisory only; chunk data remains authoritative.
        onResearchStatus?.('RESPONSE_PREPARING', 'Preparing a response…');

        const reader = response.body?.getReader();
        if (!reader) throw new Error('The server did not return a readable stream.');

        const decoder = new TextDecoder();
        let buffer = '';
        let text = '';
        while (true) {
          const { done, value } = await reader.read();
          // First chunk switches the timer from the startup allowance to the
          // per-chunk inactivity window; every later chunk re-arms it.
          if (!done && value) sawChunk = true;
          armStreamTimer(sawChunk ? this.timeout : this.startupTimeout);
          if (done) break;
          metrics.browserFirstResponseByteMs ??= performance.now() - requestStartedAt;
          buffer += decoder.decode(value, { stream: true });
          const frames = buffer.split('\n\n');
          buffer = frames.pop() || '';
          for (const frame of frames) {
            if (!frame.trim().startsWith('data:')) continue;
            const raw = frame.trim().slice(5).trim();
            if (!raw || raw === '[DONE]') continue;
            const payload = JSON.parse(raw);
            if (payload.type === 'error') throw failFrom(payload);
            if (payload.type === 'chunk' && typeof payload.text === 'string') {
              text += payload.text;
              metrics.frontendChunkCount += 1;
              metrics.frontendFirstChunkMs ??= performance.now() - requestStartedAt;
              yield payload.text;
            }
            if (payload.type === 'done') {
              state.finalPayload = {
                type: 'done',
                text: typeof payload.text === 'string' ? payload.text : text,
                model: payload.model || this.model,
                research: payload.research || null,
                sources: Array.isArray(payload.sources) ? payload.sources : [],
                code: payload.code || null,
                metrics: payload.metrics || null
              };
            }
          }
        }

        if (buffer.trim()) {
          const raw = buffer.trim();
          const payload = raw.startsWith('data:') ? JSON.parse(raw.slice(5).trim()) : JSON.parse(raw);
          if (payload.type === 'error') throw failFrom(payload);
          if (payload.type === 'chunk' && typeof payload.text === 'string') {
            text += payload.text;
            metrics.frontendChunkCount += 1;
            metrics.frontendFirstChunkMs ??= performance.now() - requestStartedAt;
            yield payload.text;
          }
          if (payload.type === 'done') {
            state.finalPayload = {
              type: 'done',
              text: typeof payload.text === 'string' ? payload.text : text,
              model: payload.model || this.model,
              research: payload.research || null,
              sources: Array.isArray(payload.sources) ? payload.sources : [],
              code: payload.code || null,
              metrics: payload.metrics || null
            };
          }
        }

        if (!state.finalPayload || !String(state.finalPayload.text || '').trim()) {
          throw new Error('The AI response stream ended unexpectedly.');
        }
      } catch (error) {
        if (error?.name === 'AbortError') {
          const cancelled = Boolean(signal?.aborted);
          const wrapped = new Error(cancelled ? 'The request was cancelled.' : 'The request took too long. Please try again.');
          wrapped.category = cancelled ? 'aborted' : 'timeout';
          throw wrapped;
        }
        throw error;
      } finally {
        window.clearTimeout(streamTimer);
        window.clearTimeout(ceilingTimer);
        if (statusTimer) window.clearInterval(statusTimer);
        signal?.removeEventListener('abort', abortRequest);
      }
    }).call(this);

    return {
      [Symbol.asyncIterator]() {
        return iterator;
      },
      get finalPayload() {
        return state.finalPayload;
      },
      get metrics() {
        return state.metrics;
      }
    };
  }

  async generateResponse(messages, { signal, searchWeb = false, onResearchStatus, onChunk, startedAt } = {}) {
    let fullText = '';
    try {
      const stream = this.generateStream(messages, { signal, searchWeb, onResearchStatus, startedAt });
      for await (const chunk of stream) {
        fullText += chunk;
        onChunk?.(chunk);
      }

      const finalPayload = stream.finalPayload || { text: fullText };
      if (stream.metrics) stream.metrics.frontendTotalMs = performance.now() - (Number.isFinite(startedAt) ? startedAt : performance.now());
      const text = typeof finalPayload.text === 'string' ? finalPayload.text : fullText;

      if (!String(text || '').trim()) {
        return {
          ok: false,
          error: 'The AI returned an empty response.'
        };
      }

      return {
        ok: true,
        text,
        model: finalPayload.model || this.model,
        streaming: true,
        research: finalPayload.research || null,
        sources: Array.isArray(finalPayload.sources) ? finalPayload.sources : [],
        code: finalPayload.code || null,
        metrics: { ...stream.metrics, ...(finalPayload.metrics || {}) }
      };
    } catch (error) {
      const partialText = fullText.trim();
      const humanError = partialText
        ? 'WHYspace stopped before finishing this response.'
        : (error?.message || 'WHYspace could not finish generating this response.');

      return {
        ok: false,
        error: humanError,
        // Provenance for the shared notification system: a partial answer is
        // an interruption (inline, never a dialog); otherwise carry the
        // status/code/category the failure was raised with.
        category: partialText ? 'aborted' : (error?.category || undefined),
        code: error?.code || undefined,
        status: error?.status || undefined,
        retryAfter: Number.isFinite(Number(error?.retryAfter)) && Number(error.retryAfter) >= 1
          ? Math.ceil(Number(error.retryAfter))
          : undefined,
        partialText: partialText || null,
        streaming: true
      };
    }
  }
}
