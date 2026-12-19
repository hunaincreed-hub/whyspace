import test from 'node:test';
import assert from 'node:assert/strict';
import { createOllamaProvider } from './aiProvider.mjs';

const jsonResponse = (payload, status = 200) => ({ ok: status >= 200 && status < 300, status, json: async () => payload });

test('Ollama sends non-streaming chat with bounded context and output', async () => {
  let captured;
  const provider = createOllamaProvider({ fetchImpl: async (url, options) => {
    captured = { url: new URL(url), options, body: JSON.parse(options.body) };
    return jsonResponse({ message: { role: 'assistant', content: 'Hello from local Ollama.' }, done: true });
  } });
  const result = await provider.generate([{ role: 'user', content: 'Hello WHYspace.' }]);
  assert.equal(captured.url.href, 'http://127.0.0.1:11434/api/chat');
  assert.equal(captured.body.model, 'qwen2.5:3b');
  assert.equal(captured.body.stream, false);
  assert.equal(captured.body.keep_alive, '10m');
  assert.deepEqual(captured.body.options, { num_ctx: 8192, num_predict: 512 });
  assert.equal(result.text, 'Hello from local Ollama.');
  assert.equal(result.provider, 'Ollama');
});

test('Ollama health distinguishes online and missing model states', async () => {
  const online = createOllamaProvider({ fetchImpl: async () => jsonResponse({ models: [{ name: 'qwen2.5:3b', model: 'qwen2.5:3b' }] }) });
  assert.deepEqual(await online.healthCheck(), { provider: 'Ollama', model: 'qwen2.5:3b', status: 'ONLINE' });
  const missing = createOllamaProvider({ fetchImpl: async () => jsonResponse({ models: [{ name: 'other:latest' }] }) });
  const health = await missing.healthCheck();
  assert.equal(health.code, 'OLLAMA_MODEL_NOT_FOUND');
  assert.match(health.message, /ollama pull qwen2\.5:3b/);
});

test('Ollama streams newline-delimited JSON chunks before the response ends', async () => {
  let streamController;
  let requestBody;
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    timeout: 1000,
    keepAlive: '20m',
    fetchImpl: async (_url, options) => {
      requestBody = JSON.parse(options.body);
      return ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          streamController = controller;
          controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"Hello "}}\n'));
        }
      })
      });
    }
  });

  const parts = [];
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }], { onChunk: (value) => parts.push(value) });
  const iterator = stream[Symbol.asyncIterator]();
  assert.deepEqual(await iterator.next(), { value: 'Hello ', done: false });
  streamController.enqueue(encoder.encode('{"message":{"role":"assistant","content":"world"}}\n{"done":true,"prompt_eval_count":24,"eval_count":2,"prompt_eval_duration":1000000,"eval_duration":2000000}\n'));
  streamController.close();
  assert.deepEqual(await iterator.next(), { value: 'world', done: false });
  assert.equal((await iterator.next()).done, true);
  assert.deepEqual(parts, ['Hello ', 'world']);
  assert.equal(requestBody.keep_alive, '20m');
  assert.deepEqual({
    promptTokens: stream.finalPayload.metrics.promptTokens,
    outputTokens: stream.finalPayload.metrics.outputTokens,
    promptEvaluationMs: stream.finalPayload.metrics.promptEvaluationMs,
    generationMs: stream.finalPayload.metrics.generationMs
  }, { promptTokens: 24, outputTokens: 2, promptEvaluationMs: 1, generationMs: 2 });
  assert.ok(stream.finalPayload.metrics.modelTtftMs >= 0);
});

test('Ollama startup timeout aborts a stream that never sends first bytes (Phase 5)', async () => {
  // Headers arrive but the body emits nothing — the two-phase timer is still
  // in its startup allowance (send -> first byte), governed by startupTimeout.
  const provider = createOllamaProvider({
    startupTimeout: 10,
    timeout: 60_000,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () => controller.error(new Error('aborted')), { once: true });
        }
      })
    })
  });
  const iterator = provider.generateStream([{ role: 'user', content: 'Hi' }])[Symbol.asyncIterator]();
  await assert.rejects(iterator.next(), (error) => error.code === 'OLLAMA_TIMEOUT');
});

test('after the first chunk the inactivity window governs, not the startup allowance (Phase 5)', async () => {
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    startupTimeout: 60_000, // would never fire — bytes already arrived
    timeout: 40,            // post-chunk inactivity: this must fire
    maxStreamDuration: 10_000,
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          let stopped = false;
          signal.addEventListener('abort', () => {
            stopped = true;
            try { controller.error(new Error('aborted')); } catch { /* already errored */ }
          }, { once: true });
          // One chunk, then permanent silence: only the inactivity phase can
          // end this stream, proving the timer switched phases at first data.
          controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"first "}}\n'));
          void stopped;
        }
      })
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }]);
  await assert.rejects(
    (async () => { for await (const chunk of stream) { /* drain */ } })(),
    (error) => error.code === 'OLLAMA_TIMEOUT'
  );
  assert.equal(stream.finalPayload, null, 'an idle-killed stream never produces a final payload');
});

test('Ollama classifies missing models and generation errors', async () => {
  const missing = createOllamaProvider({ fetchImpl: async () => jsonResponse({ error: "model 'qwen2.5:3b' not found" }, 404) });
  await assert.rejects(missing.generate([{ role: 'user', content: 'Hello' }]), (error) => error.code === 'OLLAMA_MODEL_NOT_FOUND');
  const failed = createOllamaProvider({ fetchImpl: async () => jsonResponse({ error: 'internal failure' }, 500) });
  await assert.rejects(failed.generate([{ role: 'user', content: 'Hello' }]), (error) => error.code === 'OLLAMA_GENERATION_ERROR');
});

test('Ollama classifies unavailable and timed out requests', async () => {
  const offline = createOllamaProvider({ fetchImpl: async () => { throw new TypeError('fetch failed'); } });
  await assert.rejects(offline.generate([{ role: 'user', content: 'Hello' }]), (error) => error.code === 'OLLAMA_OFFLINE');
  const timeout = createOllamaProvider({ timeout: 1, fetchImpl: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))) });
  await assert.rejects(timeout.generate([{ role: 'user', content: 'Hello' }]), (error) => error.code === 'OLLAMA_TIMEOUT');
});

test('an empty streamed response is rejected, never returned as content', async () => {
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"done":true,"eval_count":0}\n'));
          controller.close();
        }
      })
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }]);
  await assert.rejects(
    (async () => { for await (const chunk of stream) { /* drain */ } })(),
    (error) => error.code === 'OLLAMA_GENERATION_ERROR'
  );
  assert.equal(stream.finalPayload, null, 'an empty stream never hands content back');
});

test('a mid-stream failure rejects the generator and never yields a final payload', async () => {
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"partial "}}\n'));
          controller.error(new Error('socket reset mid-generation'));
        }
      })
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }]);
  await assert.rejects(
    (async () => { for await (const chunk of stream) { /* drain */ } })(),
    /socket reset mid-generation/
  );
  assert.equal(stream.finalPayload, null, 'an interrupted stream must not produce a final payload');
});

// --- Phase 5 reliability: inactivity timeout + absolute ceiling --------------

test('an actively producing stream outlives the inactivity timeout (Phase 5)', async () => {
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    timeout: 150,          // inactivity: every gap between chunks is well under this
    maxStreamDuration: 10_000,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        async start(controller) {
          for (let index = 0; index < 5; index += 1) {
            await new Promise((resolve) => setTimeout(resolve, 50));
            controller.enqueue(encoder.encode(`{"message":{"role":"assistant","content":"part${index} "}}\n`));
          }
          controller.enqueue(encoder.encode('{"done":true,"prompt_eval_count":3,"eval_count":5}\n'));
          controller.close();
        }
      })
    })
  });
  const parts = [];
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }], { onChunk: (value) => parts.push(value) });
  for await (const chunk of stream) { /* drain */ }
  // Total span ≈ 250 ms > the 150 ms inactivity window: under the old
  // absolute timeout this stream would have been killed mid-answer.
  assert.deepEqual(parts, ['part0 ', 'part1 ', 'part2 ', 'part3 ', 'part4 ']);
  assert.equal(stream.finalPayload.text, 'part0 part1 part2 part3 part4 ');
});

test('the absolute stream ceiling still fails a never-ending stream (Phase 5)', async () => {
  const encoder = new TextEncoder();
  const provider = createOllamaProvider({
    timeout: 10_000,       // inactivity is never reached — chunks keep flowing
    maxStreamDuration: 120, // but the whole-stream ceiling is
    fetchImpl: async (_url, { signal }) => ({
      ok: true,
      status: 200,
      body: new ReadableStream({
        start(controller) {
          let stopped = false;
          signal.addEventListener('abort', () => {
            stopped = true;
            try { controller.error(new Error('aborted')); } catch { /* already errored */ }
          }, { once: true });
          const tick = () => {
            if (stopped) return;
            try { controller.enqueue(encoder.encode('{"message":{"role":"assistant","content":"x"}}\n')); } catch { return; }
            setTimeout(tick, 30);
          };
          setTimeout(tick, 30);
        }
      })
    })
  });
  const stream = provider.generateStream([{ role: 'user', content: 'Hi' }]);
  await assert.rejects(
    (async () => { for await (const chunk of stream) { /* drain */ } })(),
    (error) => error.code === 'OLLAMA_TIMEOUT'
  );
  assert.equal(stream.finalPayload, null, 'a ceiling-killed stream never produces a final payload');
});