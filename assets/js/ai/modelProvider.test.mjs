// ModelProvider — the browser half of model routing: the provider AND the
// selected model are sent with every /api/generate request so the server can
// route per request (there is no client-side fallback either way).
import test from 'node:test';
import assert from 'node:assert/strict';
import { ModelProvider } from './modelProvider.js';

const installBrowser = (t) => {
  const previous = globalThis.window;
  globalThis.window = {
    location: { search: '' },
    setTimeout: (...args) => setTimeout(...args),
    clearTimeout: (id) => clearTimeout(id),
    setInterval: (...args) => setInterval(...args),
    clearInterval: (id) => clearInterval(id)
  };
  t.after(() => {
    if (previous === undefined) delete globalThis.window;
    else globalThis.window = previous;
  });
};

const streamingResponse = (frames) => ({
  ok: true,
  status: 200,
  body: {
    getReader() {
      const queue = [...frames];
      return {
        read: async () => (queue.length
          ? { done: false, value: new TextEncoder().encode(queue.shift()) }
          : { done: true, value: undefined })
      };
    }
  }
});

const captureFetch = (t, frames) => {
  const calls = [];
  const original = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    calls.push({ url, method: options.method, body: JSON.parse(options.body) });
    return streamingResponse(frames);
  };
  t.after(() => {
    if (original === undefined) delete globalThis.fetch;
    else globalThis.fetch = original;
  });
  return calls;
};

const FRAMES = [
  'data: {"type":"chunk","text":"Hello"}\n\n',
  'data: {"type":"done","text":"Hello"}\n\n'
];

test('the selected provider AND model travel in every generate request', async (t) => {
  installBrowser(t);
  const calls = captureFetch(t, FRAMES);
  const modelProvider = new ModelProvider({ provider: 'gemini', model: 'gemini-2.5-flash' });

  const result = await modelProvider.generateResponse([{ role: 'user', content: 'Hello' }]);

  assert.equal(result.ok, true);
  assert.equal(result.text, 'Hello');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/generate');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].body.provider, 'gemini');
  assert.equal(calls[0].body.model, 'gemini-2.5-flash');
});

test('an empty model is still sent, so the server — not the client — applies its default', async (t) => {
  installBrowser(t);
  const calls = captureFetch(t, FRAMES);
  const modelProvider = new ModelProvider({ provider: 'ollama', model: 'qwen2.5:3b' });
  modelProvider.setModel('');

  await modelProvider.generateResponse([{ role: 'user', content: 'Hello' }]);

  assert.equal(calls[0].body.model, '');
  assert.equal(calls[0].body.provider, 'ollama');
});

test('selection setters accept only supported providers and trimmed names', (t) => {
  installBrowser(t);
  const modelProvider = new ModelProvider();

  assert.equal(modelProvider.setProvider('ollama-cloud'), 'ollama', 'the REMOVED provider resolves to local, never to a cloud id');
  assert.equal(modelProvider.setProvider('gemini'), 'gemini', 'Gemini is a first-class selectable provider');
  assert.equal(modelProvider.setProvider('groq'), 'groq', 'Groq is a first-class selectable provider');
  assert.equal(modelProvider.setProvider('some-other-provider'), 'ollama', 'an unknown provider never routes away from local');
  assert.equal(modelProvider.setProvider(undefined), 'ollama');

  assert.equal(modelProvider.setModel('  llama3.2:1b  '), 'llama3.2:1b');
  assert.equal(modelProvider.setModel(null), '');
  assert.equal(modelProvider.setModel(undefined), '');
});

test('the constructor cannot be tricked into an unknown provider either', (t) => {
  installBrowser(t);
  const sneaky = new ModelProvider({ provider: 'evil-provider', model: 'x' });
  assert.equal(sneaky.provider, 'ollama', 'an unknown provider id falls back to LOCAL, never to a cloud one');
  const cloud = new ModelProvider({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });
  assert.equal(cloud.provider, 'gemini');
});

// --- Phase 5 reliability: inactivity timeout + absolute ceiling --------------

test('an actively streaming response outlives the inactivity timeout (Phase 5)', async (t) => {
  installBrowser(t);
  const frames = [
    'data: {"type":"chunk","text":"one "}\n\n',
    'data: {"type":"chunk","text":"two "}\n\n',
    'data: {"type":"chunk","text":"three "}\n\n',
    'data: {"type":"done","text":"one two three"}\n\n'
  ];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        let index = 0;
        return {
          read: async () => {
            if (index >= frames.length) return { done: true, value: undefined };
            // 60 ms per frame: the total span (~180 ms) exceeds the 150 ms
            // inactivity window, but no single gap does — under the old
            // absolute timeout this response would have been aborted.
            await new Promise((resolve) => setTimeout(resolve, 60));
            return { done: false, value: new TextEncoder().encode(frames[index++]) };
          }
        };
      }
    }
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  const modelProvider = new ModelProvider({ timeout: 150, maxDuration: 10000 });
  const result = await modelProvider.generateResponse([{ role: 'user', content: 'Hello' }]);

  assert.equal(result.ok, true, 'an active stream must not be killed by the inactivity window');
  assert.equal(result.text, 'one two three');
});

test('a dead stream still fails fast with the timeout category (Phase 5)', async (t) => {
  installBrowser(t);
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, options) => ({
    ok: true,
    status: 200,
    body: {
      getReader() {
        return {
          // Never resolves on its own; rejects only when the request signal
          // aborts — exactly how a real aborted fetch body behaves.
          read: () => new Promise((_resolve, reject) => {
            options.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')), { once: true });
          })
        };
      }
    }
  });
  t.after(() => { globalThis.fetch = originalFetch; });

  // No chunk ever arrives, so the request is governed by the STARTUP
  // allowance (send -> first chunk), not by the post-chunk inactivity window.
  const modelProvider = new ModelProvider({ startupTimeout: 50, timeout: 60000, maxDuration: 10000 });
  const result = await modelProvider.generateResponse([{ role: 'user', content: 'Hello' }]);

  assert.equal(result.ok, false);
  assert.equal(result.category, 'timeout', 'a stalled connection reports a timeout, not a success');
  assert.match(result.error, /took too long/i);
});
