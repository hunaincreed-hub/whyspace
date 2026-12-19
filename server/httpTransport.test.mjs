// Phase 5 reliability — the live Ollama transport (node:http).
//
// These tests pin the exact contract server/aiProvider.mjs consumes
// ({ ok, status, headers, body.getReader(), json() }) and the three
// properties that exist because undici's built-in 300 s header/body timeouts
// killed long CPU prefills and were misreported as OLLAMA_OFFLINE:
//   1. late response headers are fine — the transport has NO header timeout;
//   2. an aborted signal destroys the socket so the provider's OWN timers
//      produce the abort (their classified error, never a transport one);
//   3. connection failures still reject, so the provider maps them to
//      OLLAMA_OFFLINE as before.
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { httpRequest } from './httpTransport.mjs';

const withServer = async (handler, run) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    return await run(base);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
};

test('GET resolves the fetch-shaped response: ok, status, headers, and json()', async () => {
  await withServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'x-provider': 'ollama' });
    res.end(JSON.stringify({ models: [{ name: 'qwen2.5:3b' }] }));
  }, async (base) => {
    const response = await httpRequest(new URL(`${base}/api/tags`));
    assert.equal(response.ok, true);
    assert.equal(response.status, 200);
    assert.equal(response.headers['x-provider'], 'ollama');
    const payload = await response.json();
    assert.equal(payload.models[0].name, 'qwen2.5:3b');
  });
});

test('POST body arrives intact and the body stream is reader-consumable', async () => {
  await withServer((req, res) => {
    let raw = '';
    req.on('data', (chunk) => { raw += chunk; });
    req.on('end', () => {
      const parsed = JSON.parse(raw);
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      res.end(`{"message":{"content":"${parsed.messages[0].content}"}}\n`);
    });
  }, async (base) => {
    const response = await httpRequest(new URL(`${base}/api/chat`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'ping' }] })
    });
    assert.equal(response.ok, true);
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      text += decoder.decode(value, { stream: true });
    }
    assert.match(text, /"content":"ping"/);
  });
});

test('non-2xx statuses resolve with ok=false so the provider can classify them', async () => {
  await withServer((_req, res) => {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: "model 'x' not found" }));
  }, async (base) => {
    const response = await httpRequest(new URL(`${base}/api/chat`), { method: 'POST', body: '{}' });
    assert.equal(response.ok, false);
    assert.equal(response.status, 404);
    assert.equal((await response.json()).error, "model 'x' not found");
  });
});

test('slow response headers are NOT timed out by the transport (undici regression guard)', async () => {
  // Ollama holds response headers until its first generated token; a CPU
  // prefill of minutes must not be aborted by any transport-level header
  // deadline. 400 ms here stands in for "arbitrarily later than undici's
  // 300 s" — the transport simply has no header timer to fire.
  await withServer((_req, res) => {
    setTimeout(() => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"done":true}');
    }, 400);
  }, async (base) => {
    const response = await httpRequest(new URL(`${base}/api/chat`), { method: 'POST', body: '{}' });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { done: true });
  });
});

test('an abort signal mid-stream destroys the socket and rejects the reader', async () => {
  await withServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/x-ndjson' });
    res.write('{"message":{"content":"first "}}\n');
    // Keep the response open; the client will abort mid-body.
    req.on('close', () => { /* client hung up */ });
  }, async (base) => {
    const controller = new AbortController();
    const response = await httpRequest(new URL(`${base}/api/chat`), {
      method: 'POST',
      body: '{}',
      signal: controller.signal
    });
    const reader = response.body.getReader();
    const first = await reader.read();
    assert.match(new TextDecoder().decode(first.value), /first/);
    controller.abort();
    await assert.rejects(() => reader.read());
  });
});

test('a pre-aborted signal rejects immediately without sending a request', async () => {
  let hit = false;
  await withServer((_req, res) => { hit = true; res.writeHead(200); res.end('{}'); }, async (base) => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => httpRequest(new URL(`${base}/api/tags`), { signal: controller.signal }));
    assert.equal(hit, false, 'an already-aborted request never reaches the network');
  });
});

test('connection refused rejects so the provider maps it to OLLAMA_OFFLINE', async () => {
  // Bind then close to obtain a port with no listener.
  const probe = http.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  await assert.rejects(
    () => httpRequest(new URL(`http://127.0.0.1:${port}/api/tags`)),
    (error) => error && (error.code === 'ECONNREFUSED' || /ECONNREFUSED/i.test(String(error.message)))
  );
});
