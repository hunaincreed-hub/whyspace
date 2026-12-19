// Creator Studio — provider tests: prompt parsing, the OpenAI image adapter's
// exact wire contract (fake fetch — no network), and registry discovery
// honesty. The adapter is tested through its real code path, including the
// response shapes OpenAI documents (b64_json or url).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CF_IMAGE_MODEL,
  ProviderError,
  createCloudflareImageProvider,
  createOpenaiImageProvider,
  createProviderRegistry,
  parseDocument,
  parseOutline,
  VIDEO_REQUIREMENTS
} from './providers.mjs';

const jsonResponse = (payload, { ok = true, status = 200 } = {}) => ({
  ok,
  status,
  json: async () => payload
});

// --- parseOutline (presentation prompt syntax) -------------------------------
test('parseOutline: first line is the deck title, blank lines split slides', () => {
  const outline = parseOutline('Q4 Strategy\n\nMarket position\n- Revenue up 12%\n- Churn down\n\nRoadmap\n* Ship v2\n* Expand EU');
  assert.equal(outline.title, 'Q4 Strategy');
  assert.equal(outline.slides.length, 2);
  assert.deepEqual(outline.slides[0], { title: 'Market position', bullets: ['Revenue up 12%', 'Churn down'] });
  assert.deepEqual(outline.slides[1], { title: 'Roadmap', bullets: ['Ship v2', 'Expand EU'] });
});

test('parseOutline: markdown heading marks are stripped, empties stay sane', () => {
  assert.equal(parseOutline('# Getting Started').title, 'Getting Started');
  const single = parseOutline('Only a title');
  assert.equal(single.slides.length, 1);
  assert.equal(single.slides[0].title, 'Only a title');
  assert.deepEqual(parseOutline('').slides, []);
  assert.equal(parseOutline('   \n  ').title, 'Presentation');
  // A bullet-only block keeps its parent title rather than inventing one.
  const bulletsOnly = parseOutline('Deck\n\n- a\n- b');
  assert.deepEqual(bulletsOnly.slides, [{ title: 'Deck', bullets: ['a', 'b'] }]);
});

// --- parseDocument (document prompt syntax) ----------------------------------
test('parseDocument: title, headings, bullets and paragraphs in order', () => {
  const doc = parseDocument('Notes\n# Scope\nFirst paragraph line one\nline two.\n## Evidence\n- point one\n- point two\n\nClosing paragraph.');
  assert.equal(doc.title, 'Notes');
  assert.deepEqual(doc.blocks, [
    { type: 'title', text: 'Notes' },
    { type: 'heading', text: 'Scope' },
    { type: 'para', text: 'First paragraph line one line two.' },
    { type: 'heading', text: 'Evidence' },
    { type: 'bullet', text: 'point one' },
    { type: 'bullet', text: 'point two' },
    { type: 'para', text: 'Closing paragraph.' }
  ]);
});

test('parseDocument: markdown title marks are stripped, empty input stays honest', () => {
  assert.equal(parseDocument('# Report\nbody').title, 'Report');
  assert.equal(parseDocument('').title, 'Document');
  assert.deepEqual(parseDocument('').blocks, []);
});

// --- OpenAI image adapter wire contract --------------------------------------
const makeAdapter = (fetchImpl, env = { OPENAI_API_KEY: 'sk-test-key-12345678' }) =>
  createOpenaiImageProvider({ env, fetchImpl });

test('the adapter sends only allowlisted values and NO legacy response_format', async () => {
  const calls = [];
  const adapter = makeAdapter(async (url, options) => {
    calls.push({ url, options });
    return jsonResponse({ data: [{ b64_json: Buffer.from('PNGDATA').toString('base64') }] });
  });
  const result = await adapter.generate({ prompt: 'a quiet lake', settings: { size: '1536x1024', model: 'gpt-image-1-mini' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.openai.com/v1/images/generations');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(body, { model: 'gpt-image-1-mini', prompt: 'a quiet lake', n: 1, size: '1536x1024' });
  assert.ok(!('response_format' in body), 'legacy parameter is never sent');
  assert.equal(calls[0].options.headers.authorization, 'Bearer sk-test-key-12345678');
  assert.equal(result.mime, 'image/png');
  assert.equal(result.ext, 'png');
  assert.equal(result.bytes.toString(), 'PNGDATA');
  assert.deepEqual(result.meta, { model: 'gpt-image-1-mini', size: '1536x1024', provider: 'openai-image' });
});

test('the adapter falls back to contract defaults for hostile settings', async () => {
  const calls = [];
  const adapter = makeAdapter(async (url, options) => {
    calls.push(JSON.parse(options.body));
    return jsonResponse({ data: [{ b64_json: Buffer.from('x').toString('base64') }] });
  });
  await adapter.generate({ prompt: 'p', settings: { size: '9999x1', model: '../../etc' } });
  assert.deepEqual(calls[0], { model: 'gpt-image-1-mini', prompt: 'p', n: 1, size: '1024x1024' });
});

test('the adapter follows a documented url response and derives type from headers', async () => {
  const seen = [];
  const adapter = makeAdapter(async (url, options) => {
    seen.push(String(url));
    if (seen.length === 1) return jsonResponse({ data: [{ url: 'https://images.example.test/generated/abc.png' }] });
    return {
      ok: true,
      status: 200,
      headers: { get: (name) => (name === 'content-type' ? 'image/jpeg' : null) },
      arrayBuffer: async () => Uint8Array.from([1, 2, 3]).buffer
    };
  });
  const result = await adapter.generate({ prompt: 'p', settings: {} });
  assert.equal(seen.length, 2);
  assert.equal(seen[1], 'https://images.example.test/generated/abc.png');
  assert.deepEqual([...result.bytes], [1, 2, 3]);
  assert.equal(result.mime, 'image/jpeg');
  assert.equal(result.ext, 'jpg');
});

test('the adapter refuses non-https response URLs instead of fetching anything', async () => {
  const calls = [];
  const adapter = makeAdapter(async (url) => {
    calls.push(String(url));
    return jsonResponse({ data: [{ url: 'http://evil.test/steal' }] });
  });
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {} }),
    (error) => error instanceof ProviderError && /unusable image URL/.test(error.message)
  );
  assert.equal(calls.length, 1, 'only the generation call ran, never the fetch of a non-https URL');
});

test('provider errors are surfaced verbatim-but-redacted, never as success', async () => {
  const adapter = makeAdapter(async () => jsonResponse(
    { error: { message: "Incorrect API key provided: sk-test-key-12345678. Check your config." } },
    { ok: false, status: 401 }
  ));
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {} }),
    (error) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, 'PROVIDER_ERROR');
      assert.equal(error.details.status, 401);
      assert.ok(!error.message.includes('sk-test-key-12345678'), 'the key is redacted');
      assert.match(error.message, /\[redacted\]/);
      return true;
    }
  );
});

test('an empty payload can never become a fake success', async () => {
  const adapter = makeAdapter(async () => jsonResponse({ data: [{}] }));
  await assert.rejects(adapter.generate({ prompt: 'p', settings: {} }), /no image data/);
  const empty = makeAdapter(async () => jsonResponse({ data: [{ b64_json: '' }] }));
  await assert.rejects(empty.generate({ prompt: 'p', settings: {} }), /no image data/);
});

test('without a key the adapter reports PROVIDER_NOT_CONFIGURED and never calls fetch', async () => {
  let called = false;
  const adapter = makeAdapter(async () => { called = true; return jsonResponse({}); }, { OPENAI_API_KEY: '' });
  assert.equal(adapter.configured, false);
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {} }),
    (error) => error instanceof ProviderError && error.code === 'PROVIDER_NOT_CONFIGURED'
  );
  assert.equal(called, false);
});

test('abort signals pass through to every fetch', async () => {
  const signals = [];
  const adapter = makeAdapter(async (url, options) => {
    signals.push(options.signal);
    if (signals.length === 1) return jsonResponse({ data: [{ url: 'https://x.test/a.png' }] });
    return { ok: true, status: 200, headers: { get: () => 'image/png' }, arrayBuffer: async () => Uint8Array.from([9]).buffer };
  });
  const controller = new AbortController();
  await adapter.generate({ prompt: 'p', settings: {}, signal: controller.signal });
  assert.equal(signals.length, 2);
  assert.ok(signals.every((signal) => signal === controller.signal));
});

// --- Registry discovery honesty ---------------------------------------------
test('registry reports video as unconfigured with its real requirements', () => {
  const registry = createProviderRegistry({ env: { OPENAI_API_KEY: 'sk-live' } });
  const kinds = registry.listProviderStatus();
  const byKind = Object.fromEntries(kinds.map((entry) => [entry.kind, entry]));
  assert.deepEqual(Object.keys(byKind).sort(), ['document', 'image', 'presentation', 'video']);
  assert.deepEqual(
    byKind.image.providers.map((entry) => entry.id),
    ['cloudflare-image', 'openai-image'],
    'Cloudflare is registered first so its credentials make the free provider the default'
  );
  const cloudflare = byKind.image.providers.find((entry) => entry.id === 'cloudflare-image');
  assert.equal(cloudflare.configured, false, 'Cloudflare stays honestly unconfigured without its credentials');
  assert.deepEqual(cloudflare.requires, ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN']);
  const openai = byKind.image.providers.find((entry) => entry.id === 'openai-image');
  assert.equal(openai.configured, true);
  assert.deepEqual(openai.requires, ['OPENAI_API_KEY']);
  assert.equal(byKind.video.providers.length, 0, 'no video provider is ever invented');
  assert.deepEqual(
    byKind.video.requirements.map((entry) => entry.envVar),
    VIDEO_REQUIREMENTS.map((entry) => entry.envVar)
  );
  const payload = JSON.stringify(kinds);
  assert.ok(!payload.includes('sk-live'), 'key material never reaches discovery');
});

test('resolve refuses image/video without credentials and accepts local kinds', () => {
  const withoutKey = createProviderRegistry({ env: {} });
  const image = withoutKey.resolve('image');
  assert.equal(image.ok, false);
  assert.equal(image.error, 'PROVIDER_NOT_CONFIGURED');
  assert.deepEqual(image.requires, ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN', 'OPENAI_API_KEY']);
  assert.match(image.message, /CF_ACCOUNT_ID/);
  assert.match(image.message, /OPENAI_API_KEY/);

  const video = withoutKey.resolve('video');
  assert.equal(video.ok, false);
  assert.deepEqual(video.requires, ['REPLICATE_API_TOKEN', 'STABILITY_API_KEY', 'FAL_KEY']);
  assert.match(video.message, /Set one of REPLICATE_API_TOKEN, STABILITY_API_KEY or FAL_KEY/);

  const withKey = createProviderRegistry({ env: { OPENAI_API_KEY: 'sk-live' } });
  assert.equal(withKey.resolve('image').ok, true);
  assert.equal(withKey.resolve('presentation').provider.id, 'local');
  assert.equal(withKey.resolve('document').provider.configured, true);
});

// --- Cloudflare image adapter wire contract ----------------------------------
// Fake fetch only — no network, no credentials, no charges. The fixtures
// build real PNG/JPEG byte streams so decoding and MIME sniffing run through
// the same code path a live response would.
const makePng = (width = 1024, height = 1024) => {
  const bytes = Buffer.alloc(64);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0);
  bytes.writeUInt32BE(13, 8);
  bytes.write('IHDR', 12, 'ascii');
  bytes.writeUInt32BE(width, 16);
  bytes.writeUInt32BE(height, 20);
  return bytes;
};

const makeJpeg = (width, height) => Buffer.concat([
  Buffer.from([0xff, 0xd8]), // SOI
  Buffer.from([0xff, 0xc0, 0x00, 0x0b, 0x08, (height >> 8) & 0xff, height & 0xff, (width >> 8) & 0xff, width & 0xff, 0x01, 0x11, 0x00]),
  Buffer.from([0xff, 0xd9]) // EOI
]);

const CF_ENV = { CF_ACCOUNT_ID: 'acc-123', CF_WORKERS_AI_API_TOKEN: 'cf-token-12345678' };

const cfJsonResponse = (payload, { ok = true, status = 200, headers = {} } = {}) => ({
  ok,
  status,
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
  json: async () => payload
});

const makeCfAdapter = (fetchImpl, env = CF_ENV) => createCloudflareImageProvider({ env, fetchImpl });

test('the Cloudflare adapter posts the schema-exact body and decodes base64 to bytes', async () => {
  const calls = [];
  const png = makePng(1024, 1024);
  const adapter = makeCfAdapter(async (url, options) => {
    calls.push({ url, options });
    return cfJsonResponse({ success: true, result: { image: png.toString('base64') } });
  });
  const result = await adapter.generate({ prompt: 'a quiet lake', settings: { size: '1536x1024', model: 'gpt-image-1-mini' } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.cloudflare.com/client/v4/accounts/acc-123/ai/run/@cf/black-forest-labs/flux-1-schnell');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.authorization, 'Bearer cf-token-12345678');
  const body = JSON.parse(calls[0].options.body);
  assert.deepEqual(Object.keys(body).sort(), ['prompt', 'steps'],
    'the published schema allows only prompt and steps — size and model are never sent');
  assert.equal(body.prompt, 'a quiet lake');
  assert.equal(body.steps, 4);
  assert.equal(result.mime, 'image/png');
  assert.equal(result.ext, 'png');
  assert.ok(result.bytes.equals(png), 'base64 decodes back to the exact bytes');
  assert.deepEqual(result.meta, {
    model: CF_IMAGE_MODEL,
    provider: 'cloudflare-image',
    steps: 4,
    size: '1024x1024'
  });
});

test('the adapter sniffs JPEG output and reports the measured geometry', async () => {
  const jpeg = makeJpeg(768, 512);
  const adapter = makeCfAdapter(async () => cfJsonResponse({ success: true, result: { image: jpeg.toString('base64') } }));
  const result = await adapter.generate({ prompt: 'p', settings: {} });
  assert.equal(result.mime, 'image/jpeg');
  assert.equal(result.ext, 'jpg');
  assert.ok(result.bytes.equals(jpeg));
  assert.equal(result.meta.size, '768x512');
});

test('bytes that are not an image can never become a fake success', async () => {
  const junk = Buffer.from('this is definitely not an image');
  const adapter = makeCfAdapter(async () => cfJsonResponse({ success: true, result: { image: junk.toString('base64') } }));
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {} }),
    (error) => error instanceof ProviderError && error.code === 'PROVIDER_ERROR' && /not a recognizable image/.test(error.message)
  );
  const empty = makeCfAdapter(async () => cfJsonResponse({ success: true, result: { image: '' } }));
  await assert.rejects(empty.generate({ prompt: 'p', settings: {} }), /no image data/);
  const missing = makeCfAdapter(async () => cfJsonResponse({ success: true, result: {} }));
  await assert.rejects(missing.generate({ prompt: 'p', settings: {} }), /no image data/);
});

test('a prompt over the schema cap fails before any request is made', async () => {
  let called = false;
  const adapter = makeCfAdapter(async () => { called = true; return cfJsonResponse({}); });
  await assert.rejects(
    adapter.generate({ prompt: 'x'.repeat(2049), settings: {} }),
    (error) => error instanceof ProviderError && /at most 2048/.test(error.message) && error.details.reason === 'prompt_too_long'
  );
  assert.equal(called, false, 'the request is never sent');
  await assert.rejects(adapter.generate({ prompt: '   ', settings: {} }), /prompt is required/);
  assert.equal(called, false);
});

test('rate limits and quota exhaustion are reported honestly with status and reset time', async () => {
  const adapter = makeCfAdapter(async () => cfJsonResponse(
    { success: false, errors: [{ code: 10013, message: `Rate limited for token ${CF_ENV.CF_WORKERS_AI_API_TOKEN}` }] },
    { ok: false, status: 429, headers: { 'retry-after': '30' } }
  ));
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {} }),
    (error) => {
      assert.ok(error instanceof ProviderError);
      assert.equal(error.code, 'PROVIDER_ERROR');
      assert.equal(error.details.status, 429);
      assert.match(error.message, /rate-limited/i);
      assert.match(error.message, /free daily quota is exhausted/);
      assert.match(error.message, /00:00 UTC/);
      assert.match(error.message, /Retry after 30 seconds/);
      assert.ok(!error.message.includes(CF_ENV.CF_WORKERS_AI_API_TOKEN), 'the token is redacted');
      assert.match(error.message, /\[redacted\]/);
      return true;
    }
  );
});

test('auth and upstream failures surface as honest provider errors', async () => {
  const unauthorized = makeCfAdapter(async () => cfJsonResponse(
    { success: false, errors: [{ code: 10000, message: 'Authentication error' }] },
    { ok: false, status: 401 }
  ));
  await assert.rejects(
    unauthorized.generate({ prompt: 'p', settings: {} }),
    (error) => error.details.status === 401 && /rejected the API token/.test(error.message)
  );

  const broken = makeCfAdapter(async () => cfJsonResponse(
    { success: false, errors: [{ code: 5000, message: 'Model is temporarily unavailable' }] },
    { ok: false, status: 503 }
  ));
  await assert.rejects(
    broken.generate({ prompt: 'p', settings: {} }),
    (error) => error.details.status === 503 && /temporarily unavailable/.test(error.message)
  );

  const unreachable = makeCfAdapter(async () => { throw new Error('connect ECONNREFUSED cf-token-12345678'); });
  await assert.rejects(
    unreachable.generate({ prompt: 'p', settings: {} }),
    (error) => error.code === 'PROVIDER_ERROR' && /could not be reached/.test(error.message) && !error.message.includes('cf-token-12345678')
  );

  const notJson = makeCfAdapter(async () => ({ ok: true, status: 200, headers: { get: () => null }, json: async () => { throw new Error('bad json'); } }));
  await assert.rejects(notJson.generate({ prompt: 'p', settings: {} }), /not JSON/);
});

test('abort signals pass through and abort errors are never rewritten', async () => {
  const seen = [];
  const adapter = makeCfAdapter(async (url, options) => {
    seen.push(options.signal);
    const abortError = new Error('aborted');
    abortError.name = 'AbortError';
    throw abortError;
  });
  const controller = new AbortController();
  await assert.rejects(
    adapter.generate({ prompt: 'p', settings: {}, signal: controller.signal }),
    (error) => error.name === 'AbortError'
  );
  assert.equal(seen.length, 1);
  assert.ok(seen[0] === controller.signal);
});

test('without both credentials the adapter reports PROVIDER_NOT_CONFIGURED and never calls fetch', async () => {
  for (const env of [{}, { CF_ACCOUNT_ID: 'acc-123' }, { CF_WORKERS_AI_API_TOKEN: 'tok' }, { CF_ACCOUNT_ID: '  ', CF_WORKERS_AI_API_TOKEN: 'tok' }]) {
    let called = false;
    const adapter = makeCfAdapter(async () => { called = true; return cfJsonResponse({}); }, env);
    assert.equal(adapter.configured, false);
    assert.deepEqual(adapter.requires, ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN']);
    await assert.rejects(
      adapter.generate({ prompt: 'p', settings: {} }),
      (error) => error instanceof ProviderError && error.code === 'PROVIDER_NOT_CONFIGURED' && /CF_ACCOUNT_ID/.test(error.message)
    );
    assert.equal(called, false);
  }
  const complete = makeCfAdapter(async () => cfJsonResponse({}), CF_ENV);
  assert.equal(complete.configured, true);
});

test('a named provider is never silently substituted by another provider', () => {
  // Only OpenAI configured: asking for Cloudflare must NOT quietly hand the
  // job to OpenAI (the paid provider)…
  const openaiOnly = createProviderRegistry({ env: { OPENAI_API_KEY: 'sk-live' } });
  const askedForCloudflare = openaiOnly.resolve('image', 'cloudflare-image');
  assert.equal(askedForCloudflare.ok, false);
  assert.equal(askedForCloudflare.error, 'PROVIDER_NOT_CONFIGURED');
  assert.deepEqual(askedForCloudflare.requires, ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN']);

  // …and only Cloudflare configured: asking for OpenAI must NOT quietly hand
  // the job to Cloudflare either.
  const cloudflareOnly = createProviderRegistry({ env: CF_ENV });
  const askedForOpenai = cloudflareOnly.resolve('image', 'openai-image');
  assert.equal(askedForOpenai.ok, false);
  assert.deepEqual(askedForOpenai.requires, ['OPENAI_API_KEY']);

  // With Cloudflare configured it becomes the default for unnamed jobs;
  // OpenAI remains explicitly selectable and intact.
  assert.equal(cloudflareOnly.resolve('image').provider.id, 'cloudflare-image');
  assert.equal(cloudflareOnly.resolve('image', 'openai-image').ok, false);
  const both = createProviderRegistry({ env: { ...CF_ENV, OPENAI_API_KEY: 'sk-live' } });
  assert.equal(both.resolve('image').provider.id, 'cloudflare-image');
  assert.equal(both.resolve('image', 'openai-image').provider.id, 'openai-image');
});
