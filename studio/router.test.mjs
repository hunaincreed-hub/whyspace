// Creator Studio — router tests: a real Express server on an ephemeral port
// with a temp database, fake provider registry, and temp output directory.
// Covers discovery, submit → poll → download, honest409s, owner scoping,
// cancellation, rate limiting, and that output files are never served for
// jobs that did not complete.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJobStore } from './store.mjs';
import { createGenerationService } from './service.mjs';
import { createStudioRouter } from './router.mjs';
import { isTerminal } from './contract.mjs';

const PAYLOAD = Buffer.from('REAL-OUTPUT-BYTES');

const makeRegistry = ({ configured = true, generate } = {}) => ({
  listProviderStatus: () => [
    { kind: 'image', providers: [{ id: 'fake-image', label: 'Fake Image', configured, requires: ['FAKE_KEY'] }] },
    { kind: 'video', providers: [], requirements: [{ provider: 'Replicate', envVar: 'REPLICATE_API_TOKEN' }] },
    { kind: 'presentation', providers: [{ id: 'local', label: 'Built-in (local)', configured: true, requires: [] }] }
  ],
  resolve: (kind, providerId = null) => {
    if (kind === 'video') {
      return { ok: false, error: 'PROVIDER_NOT_CONFIGURED', requires: ['REPLICATE_API_TOKEN'], message: 'Video generation is not configured: set REPLICATE_API_TOKEN.' };
    }
    if (!configured) {
      return { ok: false, error: 'PROVIDER_NOT_CONFIGURED', requires: ['FAKE_KEY'], message: 'Image generation is not configured: set FAKE_KEY.' };
    }
    return {
      ok: true,
      provider: {
        id: providerId || 'fake-image',
        label: 'Fake',
        kind,
        configured: true,
        requires: [],
        generate: generate || (async () => ({ bytes: PAYLOAD, mime: 'image/png', ext: 'png', meta: { model: 'fake' } }))
      }
    };
  }
});

const startServer = async ({ configured = true, generate, limit = null } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-router-'));
  const store = createJobStore({ dbPath: path.join(dir, 'studio.db') });
  const outputDir = path.join(dir, 'out');
  const registry = makeRegistry({ configured, generate });
  const service = createGenerationService({
    store, registry, outputDir, schedule: (task) => task()
  });
  const app = express();
  app.use(express.json());
  // Test owner comes from a header so one server can exercise scoping.
  app.use((request, response, next) => { request.auth = { user: { id: request.headers['x-test-owner'] || 'owner-a' } }; next(); });
  app.use('/api/studio', createStudioRouter({
    store,
    service,
    registry,
    ensureOwner: (request) => request.auth.user.id,
    limit
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/studio`;
  return {
    base,
    origin: `http://127.0.0.1:${server.address().port}`,
    store,
    outputDir,
    close: async () => {
      await new Promise((resolve) => server.close(resolve));
      try { store.close(); } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true });
    }
  };
};

const waitForJob = async (base, jobId, { owner = 'owner-a', timeoutMs = 3_000 } = {}) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const response = await fetch(`${base}/jobs/${jobId}`, { headers: { 'x-test-owner': owner } });
    const { job } = await response.json();
    if (job && isTerminal(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error('job never finished');
};

test('provider discovery reports booleans and env-var names, never secrets', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.base}/providers`);
    assert.equal(response.status, 200);
    const { kinds } = await response.json();
    const image = kinds.find((entry) => entry.kind === 'image');
    assert.equal(image.providers[0].configured, true);
    assert.deepEqual(image.providers[0].requires, ['FAKE_KEY']);
    const video = kinds.find((entry) => entry.kind === 'video');
    assert.equal(video.providers.length, 0, 'no video provider is invented');
    assert.deepEqual(video.requirements.map((item) => item.envVar), ['REPLICATE_API_TOKEN']);
    const body = JSON.stringify(kinds);
    assert.ok(!/sk-|api[_-]?key\s*[:=]\s*["'][^"']{8,}/i.test(body), 'no key material in the payload');
  } finally {
    await server.close();
  }
});

test('submit → completed → download serves the real output bytes', async () => {
  const server = await startServer();
  try {
    const create = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: 'a quiet lake', settings: { size: '1024x1024' } })
    });
    assert.equal(create.status, 201);
    const { job } = await create.json();
    assert.ok(['queued', 'processing'].includes(job.status));

    const finished = await waitForJob(server.base, job.id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.outputs.length, 1);
    assert.equal(finished.outputs[0].downloadUrl, `/api/studio/jobs/${job.id}/outputs/0`);
    assert.ok(!('filename' in finished.outputs[0]), 'filesystem names are not exposed');

    // downloadUrl is absolute (already includes /api/studio), so it must be
    // joined with the ORIGIN, not with the API base a second time.
    const download = await fetch(`${server.origin}${finished.outputs[0].downloadUrl}`);
    assert.equal(download.status, 200);
    assert.equal(download.headers.get('content-type'), 'image/png');
    // Images render inline in the preview; documents download as attachments.
    assert.match(download.headers.get('content-disposition') || '', /^inline; filename=".*\.png"$/);
    assert.deepEqual(Buffer.from(await download.arrayBuffer()), PAYLOAD);
  } finally {
    await server.close();
  }
});

test('a missing credential is an honest 409 with the exact env vars and no job', async () => {
  const server = await startServer({ configured: false });
  try {
    const response = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: 'x' })
    });
    assert.equal(response.status, 409);
    const payload = await response.json();
    assert.equal(payload.error, 'PROVIDER_NOT_CONFIGURED');
    assert.deepEqual(payload.requires, ['FAKE_KEY']);
    assert.match(payload.message, /FAKE_KEY/);

    const list = await (await fetch(`${server.base}/jobs`)).json();
    assert.equal(list.jobs.length, 0, 'no phantom job row');
  } finally {
    await server.close();
  }
});

test('video reports its configuration requirements instead of pretending', async () => {
  const server = await startServer();
  try {
    const response = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'video', prompt: 'a rotating cube' })
    });
    assert.equal(response.status, 409);
    const payload = await response.json();
    assert.equal(payload.error, 'PROVIDER_NOT_CONFIGURED');
    assert.deepEqual(payload.requires, ['REPLICATE_API_TOKEN']);
  } finally {
    await server.close();
  }
});

test('owner scoping: another owner gets 404 for someone else\'s job', async () => {
  const server = await startServer();
  try {
    const create = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-owner': 'owner-a' },
      body: JSON.stringify({ kind: 'image', prompt: 'x' })
    });
    const { job } = await create.json();

    const other = await fetch(`${server.base}/jobs/${job.id}`, { headers: { 'x-test-owner': 'owner-b' } });
    assert.equal(other.status, 404);
    const download = await fetch(`${server.base}/jobs/${job.id}/outputs/0`, { headers: { 'x-test-owner': 'owner-b' } });
    assert.equal(download.status, 404);

    const list = await (await fetch(`${server.base}/jobs`, { headers: { 'x-test-owner': 'owner-b' } })).json();
    assert.equal(list.jobs.length, 0);
    await waitForJob(server.base, job.id);
  } finally {
    await server.close();
  }
});

test('invalid ids, unknown kinds and missing jobs are rejected honestly', async () => {
  const server = await startServer();
  try {
    assert.equal((await fetch(`${server.base}/jobs/not-a-uuid`)).status, 400);
    assert.equal((await fetch(`${server.base}/jobs/11111111-2222-3333-4444-555555555555`)).status, 404);
    assert.equal((await fetch(`${server.base}/jobs?kind=hologram`)).status, 400);
    const bad = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: '' })
    });
    assert.equal(bad.status, 400);
  } finally {
    await server.close();
  }
});

test('outputs are not served for jobs that never completed', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-router-'));
  const store = createJobStore({ dbPath: path.join(dir, 'studio.db') });
  const outputDir = path.join(dir, 'out');
  const job = store.createJob({ ownerId: 'owner-a', kind: 'image', prompt: 'x', settings: {} });
  // A stray file exists, but the job is still queued — it must not be served.
  mkdirSync(outputDir, { recursive: true });
  writeFileSync(path.join(outputDir, `${job.id}.png`), PAYLOAD);
  const registry = makeRegistry({});
  const service = createGenerationService({ store, registry, outputDir, schedule: (task) => task() });
  const app = express();
  app.use((request, response, next) => { request.auth = { user: { id: 'owner-a' } }; next(); });
  app.use('/api/studio', createStudioRouter({ store, service, registry, ensureOwner: (request) => request.auth.user.id }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/studio/jobs/${job.id}/outputs/0`);
    assert.equal(response.status, 404, 'an incomplete job exposes no outputs');
    assert.equal(existsSync(path.join(outputDir, `${job.id}.png`)), true, 'the file itself was never deleted');
  } finally {
    await new Promise((resolve) => server.close(resolve));
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a running job can be cancelled through the API', async () => {
  const server = await startServer({
    generate: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
  try {
    const create = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: 'x' })
    });
    const { job } = await create.json();
    const cancel = await fetch(`${server.base}/jobs/${job.id}/cancel`, { method: 'POST' });
    assert.equal(cancel.status, 200);
    const finished = await waitForJob(server.base, job.id);
    assert.equal(finished.status, 'cancelled');
    const again = await fetch(`${server.base}/jobs/${job.id}/cancel`, { method: 'POST' });
    assert.equal(again.status, 409, 'terminal jobs cannot be cancelled again');
  } finally {
    await server.close();
  }
});

test('the injected rate limiter gates submissions with 429', async () => {
  const server = await startServer({
    limit: () => ({ allowed: false, retryAfterSeconds: 42 })
  });
  try {
    const response = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: 'x' })
    });
    assert.equal(response.status, 429);
    const payload = await response.json();
    assert.equal(payload.retryAfterSeconds, 42);
    assert.match(payload.error, /Too many/);
    // Discovery is read-only and still allowed? — the limiter applies to ALL
    // studio routes, so providers is gated too; assert that honestly.
    const providers = await fetch(`${server.base}/providers`);
    assert.equal(providers.status, 429, 'the limiter covers every studio route');
  } finally {
    await server.close();
  }
});

// --- Phase 2C: duplicate protection + honest output-file failures -----------

test('a repeated identical submission while one is in flight returns the SAME job (server-side dedupe)', async () => {
  // The provider hangs until cancelled, guaranteeing an in-flight window in
  // which a double-click's second POST can arrive — deterministically.
  const server = await startServer({
    generate: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
  try {
    const body = JSON.stringify({ kind: 'image', prompt: 'duplicate canary', settings: {} });
    const post = () => fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body
    });

    const first = await post();
    assert.equal(first.status, 201);
    const { job: original } = await first.json();
    assert.ok(['queued', 'processing'].includes(original.status));

    const second = await post();
    assert.equal(second.status, 201, 'the contract is unchanged: still a created-resource answer');
    const { job: duplicate } = await second.json();
    assert.equal(duplicate.id, original.id, 'the repeat resolves to the ORIGINAL job — no second generation is paid for');

    const list = await (await fetch(`${server.base}/jobs`)).json();
    assert.equal(list.jobs.length, 1, 'exactly one job row exists');

    // Settle the hanging job so nothing is left running.
    const cancel = await fetch(`${server.base}/jobs/${original.id}/cancel`, { method: 'POST' });
    assert.equal(cancel.status, 200);
    const finished = await waitForJob(server.base, original.id);
    assert.equal(finished.status, 'cancelled');
  } finally {
    await server.close();
  }
});

test('missing and empty output files are honest 404s, never broken downloads', async () => {
  const server = await startServer();
  try {
    const create = await fetch(`${server.base}/jobs`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ kind: 'image', prompt: 'a quiet lake', settings: {} })
    });
    assert.equal(create.status, 201);
    const { job } = await create.json();
    const finished = await waitForJob(server.base, job.id);
    assert.equal(finished.status, 'completed');
    const url = `${server.origin}${finished.outputs[0].downloadUrl}`;

    // Sanity: with the real file present the download works…
    const intact = await fetch(url);
    assert.equal(intact.status, 200);

    // …but if the file vanishes behind a completed job, the API says so
    // honestly instead of 500ing or serving an empty body as an image.
    const filePath = path.join(server.outputDir, `${job.id}.png`);
    rmSync(filePath, { force: true });
    const missing = await fetch(url);
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).error, 'Output file is missing.');

    // An empty file is also refused — zero bytes is not a generated image.
    writeFileSync(filePath, Buffer.alloc(0));
    const empty = await fetch(url);
    assert.equal(empty.status, 404);
    assert.equal((await empty.json()).error, 'Output file is empty.');
  } finally {
    await server.close();
  }
});
