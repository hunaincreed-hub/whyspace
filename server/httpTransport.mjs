// Phase 5 reliability — fetch-compatible transport over node:http/https.
//
// WHY this exists (verified live 2026-11-17): Node's built-in fetch (undici)
// applies a 300 s bodyTimeout — the time between received body bytes. Ollama
// emits ZERO body bytes while it queues and prefills a large prompt on CPU
// (measured: 8048 tokens ≈ 400-500 s at ~16-20 tok/s), so undici aborted a
// healthy research report mid-prefill at ~314 s and the abort was misreported
// to the Orbit task as OLLAMA_OFFLINE ("Local AI is unavailable"). The same
// 300 s family already killed non-streaming reports via headersTimeout — that
// earlier symptom is documented in orbit/worker.mjs.
//
// This transport speaks the exact subset of the fetch Response contract the
// Ollama provider consumes ({ ok, status, headers, body.getReader(), json() })
// and imposes NO timeouts of its own: the provider's own two-phase timers
// (startup / inactivity / ceiling) are the only deadline authority, so their
// classified errors (OLLAMA_TIMEOUT) reach the caller instead of a transport
// misclassification. It is plain HTTP(S) with no redirects, no proxies, and
// no retries — all behavior the provider already owns.
//
// Tests keep injecting their own fetchImpl fakes; this is the LIVE default.
import http from 'node:http';
import https from 'node:https';
import { Readable } from 'node:stream';

export const httpRequest = (input, { method = 'GET', headers = {}, body, signal } = {}) => new Promise((resolve, reject) => {
  const url = input instanceof URL ? input : new URL(String(input));
  const client = url.protocol === 'https:' ? https : http;
  let settled = false;

  const onAbort = () => {
    // Destroying the socket mid-prefill surfaces to the provider as an abort:
    // its controller.signal.aborted is true, so the caller gets its classified
    // OLLAMA_TIMEOUT (or the caller's own cancellation) — never a transport
    // misclassification. The listener stays attached for the WHOLE request
    // (headers arrive early; idle/ceiling aborts happen well after them).
    request.destroy(new Error('aborted'));
  };
  const detach = () => signal?.removeEventListener('abort', onAbort);

  const request = client.request(url, { method, headers }, (response) => {
    if (settled) {
      response.resume();
      return;
    }
    settled = true;
    response.on('error', () => { /* propagated into the web stream below */ });
    // WHATWG stream wrapper: preserves backpressure and turns a dead socket
    // ('aborted'/'error') into stream errors the provider's reader observes.
    const webBody = Readable.toWeb(response);
    request.on('close', detach);
    resolve({
      ok: response.statusCode >= 200 && response.statusCode < 300,
      status: response.statusCode || 0,
      headers: response.headers,
      body: webBody,
      json: async () => {
        const reader = webBody.getReader();
        const decoder = new TextDecoder();
        let text = '';
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          text += decoder.decode(value, { stream: true });
        }
        text += decoder.decode();
        return JSON.parse(text);
      }
    });
  });

  request.on('error', (error) => {
    if (settled) return;
    settled = true;
    detach();
    reject(error);
  });
  if (signal) {
    if (signal.aborted) {
      detach();
      reject(signal.reason instanceof Error ? signal.reason : new Error('aborted'));
      request.destroy();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
  }
  if (body !== undefined && body !== null) request.write(body);
  request.end();
});
