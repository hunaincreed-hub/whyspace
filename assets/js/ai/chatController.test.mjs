import test from 'node:test';
import assert from 'node:assert/strict';
import { ChatController } from './chatController.js';

const installStorage = (t) => {
  const original = globalThis.localStorage;
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key)
  };
  t.after(() => {
    if (original === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = original;
  });
};

test('stable prompt uses the existing model path without requesting web search', async (t) => {
  installStorage(t);
  let requestOptions;
  const controller = new ChatController({ modelProvider: {
    model: 'test-model',
    generateResponse: async (_messages, options) => {
      requestOptions = options;
      return { ok: true, text: 'Photosynthesis converts light into chemical energy.', model: 'test-model', sources: [] };
    }
  } });
  const result = await controller.sendMessage('Explain photosynthesis.');
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Photosynthesis converts light into chemical energy.');
  assert.equal(requestOptions.searchWeb, false);
});

test('explicit search passes the preference and retains returned sources with the answer', async (t) => {
  installStorage(t);
  const source = { title: 'Official release', url: 'https://openai.com/index/release', publisher: 'openai.com', publishedAt: null, snippet: 'Release excerpt', relevance: { providerRank: 1 } };
  let requestOptions;
  const controller = new ChatController({ modelProvider: {
    model: 'test-model',
    generateResponse: async (_messages, options) => {
      requestOptions = options;
      return { ok: true, text: 'OpenAI announced a release [1].', model: 'test-model', research: { status: 'SEARCH_SUCCESS', attempted: true, available: true }, sources: [source] };
    }
  } });
  const result = await controller.sendMessage('Explain Newton\'s second law.', { searchWeb: true });
  assert.equal(result.ok, true);
  assert.equal(requestOptions.searchWeb, true);
  assert.deepEqual(result.sources, [source]);
  assert.deepEqual(controller.history.at(-1).sources, [source]);
});

test('streaming responses surface incremental text without duplicating the assistant message', async (t) => {
  installStorage(t);
  const controller = new ChatController({ modelProvider: {
    model: 'test-model',
    generateResponse: async (_messages, options) => {
      const onChunk = options.onChunk;
      onChunk?.('Hello ', 'Hello ');
      onChunk?.('world', 'Hello world');
      return { ok: true, text: 'Hello world', model: 'test-model', streaming: true, sources: [] };
    }
  } });

  const chunks = [];
  const result = await controller.sendMessage('Say hi.', {
    onChunk: (value) => chunks.push(value)
  });

  assert.equal(result.ok, true);
  assert.deepEqual(chunks, ['Hello ', 'world']);
  assert.equal(controller.history.at(-1).role, 'assistant');
  assert.equal(controller.history.at(-1).content, 'Hello world');
});

test('stopping preserves partial text and isolates a newer request from stale chunks', async (t) => {
  installStorage(t);
  const pending = [];
  const controller = new ChatController({ modelProvider: {
    model: 'test-model',
    generateResponse: (_messages, options) => new Promise((resolve) => pending.push({ options, resolve }))
  } });

  const firstResponse = controller.sendMessage('first prompt', { onChunk: () => {} });
  pending[0].options.onChunk?.('kept', 'kept');
  assert.equal(controller.stopGenerating(), true);
  assert.equal(controller.requests.size, 0);
  assert.equal(controller.history.at(-1).content, 'kept');
  assert.equal(controller.history.at(-1).streaming, false);

  const nextResponse = controller.sendMessage('next prompt');
  pending[0].options.onChunk?.(' stale', 'kept stale');
  pending[0].resolve({ ok: false, cancelled: true, partialText: 'kept' });
  assert.equal((await firstResponse).cancelled, true);
  assert.equal(controller.history.some((message) => message.content === 'kept stale'), false);

  pending[1].resolve({ ok: true, text: 'new answer', model: 'test-model' });
  assert.equal((await nextResponse).text, 'new answer');
  assert.equal(controller.history.at(-1).content, 'new answer');
});