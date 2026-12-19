// Creator Studio — generation service tests. These pin the honest-lifecycle
// rules: output is written BEFORE a job completes, failures are reported with
// their real reason, timeouts abort, cancellation is two-phase, a missing
// credential is refused at submit time, and interrupted jobs are failed (never
// silently re-run) after a restart.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJobStore } from './store.mjs';
import { createGenerationService, submissionFingerprint } from './service.mjs';
import { isTerminal } from './contract.mjs';

const OWNER = 'owner-a';

const makeRegistry = (generate, { configured = true } = {}) => ({
  listProviderStatus: () => [
    { kind: 'image', providers: [{ id: 'fake-image', label: 'Fake Image', configured, requires: ['FAKE_KEY'] }] },
    { kind: 'video', providers: [], requirements: [{ provider: 'Replicate', envVar: 'REPLICATE_API_TOKEN' }] }
  ],
  resolve: (kind, providerId = null) => {
    if (!configured) {
      return { ok: false, error: 'PROVIDER_NOT_CONFIGURED', requires: ['FAKE_KEY'], message: 'Not configured: set FAKE_KEY.' };
    }
    return {
      ok: true,
      provider: { id: providerId || 'fake-image', label: 'Fake', kind, configured: true, requires: [], generate }
    };
  }
});

const withService = async (fn, { generate, configured = true, timeoutMs = 5_000, schedule = (task) => task() } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-service-'));
  const store = createJobStore({ dbPath: path.join(dir, 'studio.db') });
  const outputDir = path.join(dir, 'out');
  const registry = makeRegistry(generate, { configured });
  const service = createGenerationService({ store, registry, outputDir, timeoutMs, schedule });
  try {
    await fn({ store, service, outputDir, registry });
  } finally {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
};

const waitForTerminal = async (store, jobId, timeoutMs = 3_000) => {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = store.getJob(jobId, OWNER);
    if (job && isTerminal(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`Job ${jobId} never reached a terminal state.`);
};

test('a successful generation writes a REAL file before completing', async () => {
  const payload = Buffer.from('PNG-BYTES-FOR-TEST');
  await withService(async ({ store, service, outputDir }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'a quiet lake', settings: { size: '1024x1024' } });
    assert.equal(submitted.ok, true);
    // Production schedules with setImmediate (status still "queued" here);
    // these tests schedule synchronously, so "processing" is also valid —
    // never terminal yet.
    assert.ok(['queued', 'processing'].includes(submitted.job.status), `unexpected status ${submitted.job.status}`);

    const job = await waitForTerminal(store, submitted.job.id);
    assert.equal(job.status, 'completed');
    assert.equal(job.error, null);
    assert.equal(job.outputs.length, 1);
    const output = job.outputs[0];
    assert.equal(output.mime, 'image/png');
    assert.ok(output.bytes > 0);

    // The bytes behind the completed job actually exist on disk.
    const filePath = path.join(outputDir, output.filename);
    assert.ok(existsSync(filePath), 'output file exists');
    assert.deepEqual(readFileSync(filePath), payload);
  }, { generate: async () => ({ bytes: payload, mime: 'image/png', ext: 'png', meta: { model: 'fake' } }) });
});

test('a provider failure becomes an honest FAILED job with the real message', async () => {
  await withService(async ({ store, service }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    const job = await waitForTerminal(store, submitted.job.id);
    assert.equal(job.status, 'failed');
    assert.equal(job.error, 'The provider refused the key.');
    assert.deepEqual(job.outputs, [], 'a failed job exposes no outputs');
  }, { generate: async () => { throw new Error('The provider refused the key.'); } });
});

test('empty provider output can never become a fake success', async () => {
  await withService(async ({ store, service, outputDir }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    const job = await waitForTerminal(store, submitted.job.id);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /no output/);
    assert.deepEqual(job.outputs, []);
    assert.equal(existsSync(path.join(outputDir, `${job.id}.png`)), false, 'no output file was written');
  }, { generate: async () => ({ bytes: Buffer.alloc(0), mime: 'image/png', ext: 'png' }) });
});

test('a provider that never answers is aborted by the timeout', async () => {
  await withService(async ({ store, service }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    const job = await waitForTerminal(store, submitted.job.id, 3_000);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /timed out after 1 seconds/);
  }, {
    timeoutMs: 1_000,
    generate: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
});

test('cancelling a running job aborts the provider and settles as cancelled', async () => {
  await withService(async ({ store, service, outputDir }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    // The provider hangs until aborted — exactly what a cancel looks like.
    const requested = service.cancel(submitted.job.id);
    assert.equal(requested.ok, true);
    const job = await waitForTerminal(store, submitted.job.id);
    assert.equal(job.status, 'cancelled');
    assert.equal(existsSync(path.join(outputDir, `${job.id}.png`)), false, 'no output for a cancelled job');
  }, {
    generate: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
});

test('cancelling a QUEUED job is instant and the job never runs', async () => {
  let ran = false;
  let pending = [];
  await withService(async ({ store, service }) => {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    assert.equal(submitted.job.status, 'queued');
    const cancelled = service.cancel(submitted.job.id);
    assert.equal(cancelled.ok, true);
    assert.equal(cancelled.job.status, 'cancelled');

    // Flush the deferred schedule: the job is already terminal, so the
    // service must skip it without ever calling the provider.
    pending.forEach((task) => task());
    pending = [];
    const job = store.getJob(submitted.job.id, OWNER);
    assert.equal(job.status, 'cancelled');
    assert.equal(ran, false, 'a cancelled-while-queued job must never start');
  }, {
    schedule: (task) => { pending.push(task); },
    generate: async () => { ran = true; return { bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' }; }
  });
});

test('a missing provider credential is refused at submit with the exact env vars', async () => {
  await withService(async ({ store, service }) => {
    const result = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    assert.equal(result.ok, false);
    assert.equal(result.status, 409);
    assert.equal(result.error, 'PROVIDER_NOT_CONFIGURED');
    assert.deepEqual(result.requires, ['FAKE_KEY']);
    assert.match(result.message, /FAKE_KEY/);
    assert.equal(store.listJobs(OWNER).length, 0, 'no phantom job is created');
  }, { configured: false });
});

test('a provider that disappears between submit and run fails honestly', async () => {
  let configured = true;
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-service-'));
  const store = createJobStore({ dbPath: path.join(dir, 'studio.db') });
  const registry = {
    listProviderStatus: () => [],
    resolve: () => (configured
      ? { ok: true, provider: { id: 'flip', label: 'Flip', kind: 'image', configured: true, requires: [], generate: async () => ({ bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' }) } }
      : { ok: false, error: 'PROVIDER_NOT_CONFIGURED', requires: ['FLIP_KEY'], message: 'Not configured: set FLIP_KEY.' })
  };
  // Deferred schedule: submit returns first, then the credential disappears,
  // and only THEN does the job start — exactly the production ordering
  // (setImmediate) where provider resolution happens at run time.
  const pending = [];
  const service = createGenerationService({ store, registry, outputDir: path.join(dir, 'out'), schedule: (task) => pending.push(task) });
  try {
    const submitted = service.submit({ ownerId: OWNER, kind: 'image', prompt: 'x' });
    configured = false; // credential removed between submit and run
    pending.splice(0).forEach((task) => task());
    const job = await waitForTerminal(store, submitted.job.id);
    assert.equal(job.status, 'failed');
    assert.match(job.error, /FLIP_KEY/);
    assert.deepEqual(job.outputs, []);
  } finally {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('jobs interrupted by a restart are failed, never re-run', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-service-'));
  const dbPath = path.join(dir, 'studio.db');
  const outputDir = path.join(dir, 'out');
  const first = createJobStore({ dbPath });
  const job = first.createJob({ ownerId: OWNER, kind: 'document', prompt: 'notes', settings: {} });
  first.markProcessing(job.id);
  first.close();

  const store = createJobStore({ dbPath });
  const service = createGenerationService({
    store,
    registry: makeRegistry(async () => ({ bytes: Buffer.from('x'), mime: 'application/pdf', ext: 'pdf' })),
    outputDir,
    schedule: (task) => task()
  });
  try {
    assert.equal(service.recoveredCount, 1);
    const recovered = store.getJob(job.id, OWNER);
    assert.equal(recovered.status, 'failed');
    assert.equal(recovered.error, 'The server restarted before this job finished.');
  } finally {
    try { store.close(); } catch { /* closed */ }
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an invalid request is rejected before anything is created', async () => {
  await withService(async ({ store, service }) => {
    assert.equal(service.submit({ ownerId: OWNER, kind: 'image', prompt: '' }).status, 400);
    assert.equal(service.submit({ ownerId: OWNER, kind: 'nope', prompt: 'x' }).status, 400);
    assert.equal(store.listJobs(OWNER).length, 0);
  }, { generate: async () => ({ bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' }) });
});

// --- Duplicate-submission protection (Phase 2C, Task 1) ---------------------

test('submissionFingerprint is stable, key-order independent, and unique per identity and work', () => {
  const base = { ownerId: OWNER, kind: 'image', prompt: 'a quiet lake', settings: { size: '1024x1024' }, providerId: 'fake-image' };
  const fingerprint = submissionFingerprint(base);
  assert.match(fingerprint, /^[0-9a-f]{64}$/, 'a real sha256 hex digest');
  assert.equal(submissionFingerprint({ ...base }), fingerprint, 'identical input hashes identically');
  // Settings key order (top level AND nested) on the wire must not defeat
  // the match — the canonical form sorts keys before hashing.
  assert.equal(
    submissionFingerprint({ ...base, settings: { model: 'm', size: '1024x1024', nested: { a: 1, b: 2 } } }),
    submissionFingerprint({ ...base, settings: { nested: { b: 2, a: 1 }, size: '1024x1024', model: 'm' } }),
    'settings are canonicalized before hashing'
  );
  // Every dimension of a submission changes the digest: no cross-user or
  // cross-work collision can silently swallow a legitimate generation.
  assert.notEqual(submissionFingerprint({ ...base, ownerId: 'owner-b' }), fingerprint, 'other owners never collide');
  assert.notEqual(submissionFingerprint({ ...base, prompt: 'another lake' }), fingerprint, 'other prompts never collide');
  assert.notEqual(submissionFingerprint({ ...base, kind: 'document' }), fingerprint, 'other kinds never collide');
  assert.notEqual(submissionFingerprint({ ...base, providerId: 'other-provider' }), fingerprint, 'other providers never collide');
  assert.notEqual(submissionFingerprint({ ...base, settings: { size: '1024x1536' } }), fingerprint, 'other settings never collide');
  // JSON-array framing: a prompt that mimics the framing cannot forge a match.
  assert.notEqual(submissionFingerprint({ ...base, prompt: 'a quiet lake", "x' }), fingerprint);
});

test('an identical submission while one is in flight returns the ORIGINAL job, creating no duplicate row', async () => {
  const pending = [];
  await withService(async ({ store, service }) => {
    const request = { ownerId: OWNER, kind: 'image', prompt: 'a quiet lake', settings: { size: '1024x1024' } };
    const first = service.submit(request);
    assert.equal(first.ok, true);
    assert.equal(first.job.status, 'queued', 'deferred schedule keeps the job in flight');

    // The accidental double-click / repeated form post / network retry.
    const second = service.submit({ ...request });
    assert.equal(second.ok, true, 'the duplicate is still a valid 201-class answer');
    assert.equal(second.duplicate, true, 'the repeat is flagged as a duplicate');
    assert.equal(second.job.id, first.job.id, 'the ORIGINAL job is returned');
    assert.equal(store.listJobs(OWNER).length, 1, 'no second job row was created');

    pending.splice(0).forEach((task) => task());
    const finished = await waitForTerminal(store, first.job.id);
    assert.equal(finished.status, 'completed');
    assert.equal(finished.outputs.length, 1, 'the single job produced the single output');
  }, {
    schedule: (task) => { pending.push(task); },
    generate: async () => ({ bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' })
  });
});

test('a duplicate arriving while the provider is already running is deduplicated too', async () => {
  await withService(async ({ store, service }) => {
    const request = { ownerId: OWNER, kind: 'image', prompt: 'in-flight', settings: {} };
    const first = service.submit(request);
    assert.equal(first.job.status, 'processing', 'sync schedule starts the job immediately');

    const second = service.submit({ ...request });
    assert.equal(second.duplicate, true, 'the double-click during processing is caught');
    assert.equal(second.job.id, first.job.id);
    assert.equal(store.listJobs(OWNER).length, 1);

    // Settle honestly: cancel the hanging call so nothing is left running.
    service.cancel(first.job.id);
    const finished = await waitForTerminal(store, first.job.id);
    assert.equal(finished.status, 'cancelled');
  }, {
    generate: ({ signal }) => new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    })
  });
});

test('duplicate protection releases when the job settles — a legitimate re-run creates a new job', async () => {
  await withService(async ({ store, service }) => {
    const request = { ownerId: OWNER, kind: 'image', prompt: 'a quiet lake', settings: { size: '1024x1024' } };
    const first = service.submit(request);
    await waitForTerminal(store, first.job.id); // completed → guard released

    const again = service.submit({ ...request });
    assert.equal(again.ok, true);
    assert.ok(!again.duplicate, 'a finished job never blocks the next generation');
    assert.notEqual(again.job.id, first.job.id, 'the re-run gets its own job');
    await waitForTerminal(store, again.job.id);
    assert.equal(store.listJobs(OWNER).length, 2, 'two legitimate generations, two jobs');
  }, { generate: async () => ({ bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' }) });
});

test('duplicate protection is scoped by owner and provider — nobody shares another user\'s job', async () => {
  const pending = [];
  await withService(async ({ store, service }) => {
    const mine = service.submit({ ownerId: 'owner-a', kind: 'image', prompt: 'same words', settings: {} });
    assert.equal(mine.ok, true);

    const theirs = service.submit({ ownerId: 'owner-b', kind: 'image', prompt: 'same words', settings: {} });
    assert.ok(!theirs.duplicate, 'another owner submitting identical words gets their own job');
    assert.notEqual(theirs.job.id, mine.job.id);

    const otherProvider = service.submit({ ownerId: 'owner-a', kind: 'image', prompt: 'same words', settings: {}, providerId: 'second-image' });
    assert.ok(!otherProvider.duplicate, 'a different provider is different work');
    assert.notEqual(otherProvider.job.id, mine.job.id);

    assert.equal(store.listJobs('owner-a').length, 2);
    assert.equal(store.listJobs('owner-b').length, 1);
    // Jobs stay queued (schedule deferred) — rows exist, nothing ran, and
    // every owner sees exactly their own.
    assert.equal(store.getJob(theirs.job.id, 'owner-a'), undefined, 'owner scoping holds for the duplicate check too');
  }, { schedule: (task) => { pending.push(task); }, generate: async () => ({ bytes: Buffer.from('x'), mime: 'image/png', ext: 'png' }) });
});
