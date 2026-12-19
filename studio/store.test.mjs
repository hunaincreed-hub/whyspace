// Creator Studio — job store tests: lifecycle transitions, two-phase cancel,
// owner scoping, terminal guards, and honest restart recovery. Uses a temp
// database (never data/orbit.db or user data).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createJobStore } from './store.mjs';
import { JOB_STATUS, isTerminal } from './contract.mjs';

const OWNER = 'owner-a';
const OTHER = 'owner-b';

const withStore = (fn, options = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'studio-store-'));
  const dbPath = path.join(dir, 'studio.db');
  const store = createJobStore({ dbPath, ...options });
  try {
    fn({ store, reopen: () => createJobStore({ dbPath, ...options }) });
  } finally {
    try { store.close(); } catch { /* already closed by reopen */ }
    rmSync(dir, { recursive: true, force: true });
  }
};

const seed = (store, overrides = {}) => store.createJob({
  ownerId: OWNER,
  kind: 'image',
  prompt: 'a quiet mountain lake',
  settings: { size: '1024x1024' },
  ...overrides
});

test('a new job starts queued with settings and no outputs', () => {
  withStore(({ store }) => {
    const job = seed(store);
    assert.equal(job.status, JOB_STATUS.QUEUED);
    assert.deepEqual(job.settings, { size: '1024x1024' });
    assert.deepEqual(job.outputs, []);
    assert.equal(job.error, null);
    assert.ok(job.createdAt > 0);
  });
});

test('owner scoping: another owner can neither read nor list the job', () => {
  withStore(({ store }) => {
    const job = seed(store);
    assert.equal(store.getJob(job.id, OTHER), undefined);
    assert.equal(store.listJobs(OTHER).length, 0);
    assert.equal(store.listJobs(OWNER).length, 1);
    assert.equal(store.listJobs(OWNER, { kind: 'document' }).length, 0);
    assert.equal(store.listJobs(OWNER, { kind: 'image' }).length, 1);
  });
});

test('markProcessing runs once and refuses cancelled or already-claimed jobs', () => {
  withStore(({ store }) => {
    const job = seed(store);
    const processing = store.markProcessing(job.id);
    assert.equal(processing.status, JOB_STATUS.PROCESSING);
    assert.ok(processing.startedAt > 0);
    assert.equal(store.markProcessing(job.id), null, 'second claim must fail');

    const other = seed(store);
    store.requestCancel(other.id);
    assert.equal(store.markProcessing(other.id), null, 'cancelled-while-queued must never run');
  });
});

test('completion records output metadata; terminal jobs can never be re-opened', () => {
  withStore(({ store }) => {
    const job = seed(store);
    store.markProcessing(job.id);
    const outputs = [{ index: 0, filename: `${job.id}.png`, mime: 'image/png', bytes: 10, meta: {} }];
    const done = store.completeJob(job.id, outputs);
    assert.equal(done.ok, true);
    assert.equal(done.job.status, JOB_STATUS.COMPLETED);
    assert.deepEqual(done.job.outputs, outputs);

    assert.equal(store.completeJob(job.id, outputs).ok, false, 'already terminal');
    assert.equal(store.failJob(job.id, 'late failure').ok, false, 'already terminal');
    assert.equal(store.requestCancel(job.id).ok, false, 'already terminal');
    assert.equal(store.markProcessing(job.id), null, 'already terminal');
  });
});

test('failure records the honest error message', () => {
  withStore(({ store }) => {
    const job = seed(store);
    store.markProcessing(job.id);
    const failed = store.failJob(job.id, 'The provider refused the key.');
    assert.equal(failed.ok, true);
    assert.equal(failed.job.status, JOB_STATUS.FAILED);
    assert.equal(failed.job.error, 'The provider refused the key.');
    assert.ok(isTerminal(failed.job.status));
  });
});

test('cancel is two-phase: queued cancels instantly, processing only requests', () => {
  withStore(({ store }) => {
    const queued = seed(store);
    const immediate = store.requestCancel(queued.id);
    assert.equal(immediate.ok, true);
    assert.equal(immediate.phase, 'cancelled');
    assert.equal(immediate.job.status, JOB_STATUS.CANCELLED);

    const running = seed(store);
    store.markProcessing(running.id);
    const requested = store.requestCancel(running.id);
    assert.equal(requested.ok, true);
    assert.equal(requested.phase, 'requested');
    assert.equal(requested.job.status, JOB_STATUS.PROCESSING, 'still running until the service observes it');
    assert.equal(store.isCancelRequested(running.id), true);

    const settled = store.cancelJob(running.id);
    assert.equal(settled.ok, true);
    assert.equal(settled.job.status, JOB_STATUS.CANCELLED);
    assert.equal(store.isCancelRequested(running.id), false);
  });
});

test('recoverInterrupted fails stranded queued/processing jobs with an explicit message', () => {
  withStore(({ store, reopen }) => {
    const queued = seed(store);
    const running = seed(store);
    store.markProcessing(running.id);
    const finished = seed(store);
    store.markProcessing(finished.id);
    store.completeJob(finished.id, []);
    store.close();

    const recovered = reopen();
    try {
      assert.equal(recovered.recoverInterrupted(), 2, 'exactly the stranded jobs');
      assert.equal(recovered.getJob(queued.id, OWNER).status, JOB_STATUS.FAILED);
      const failedRunning = recovered.getJob(running.id, OWNER);
      assert.equal(failedRunning.status, JOB_STATUS.FAILED);
      assert.equal(failedRunning.error, 'The server restarted before this job finished.');
      assert.equal(recovered.getJob(finished.id, OWNER).status, JOB_STATUS.COMPLETED, 'finished jobs untouched');
      assert.equal(recovered.recoverInterrupted(), 0, 'idempotent');
    } finally {
      recovered.close();
    }
  });
});

test('history returns newest first and respects the limit', () => {
  // A monotonic clock makes creation order deterministic even when several
  // jobs land in the same real millisecond.
  let tick = 1_000;
  withStore(({ store }) => {
    const ids = [];
    for (let index = 0; index < 5; index += 1) ids.push(seed(store).id);
    const listed = store.listJobs(OWNER, { limit: 3 });
    assert.equal(listed.length, 3);
    // Newest first with a limit of 3 → the THREE most recently created jobs,
    // in reverse creation order.
    assert.deepEqual(listed.map((job) => job.id), ids.slice(-3).reverse());
  }, { now: () => (tick += 1) });
});

test('job history and completed outputs survive a reopen — a restart never loses past work', () => {
  withStore(({ store, reopen }) => {
    const job = seed(store);
    store.markProcessing(job.id);
    store.completeJob(job.id, [{
      index: 0,
      filename: `${job.id}.png`,
      mime: 'image/png',
      bytes: 14005,
      meta: { model: '@cf/black-forest-labs/flux-1-schnell', size: '1024x1024' }
    }]);
    // Simulated restart: close the handle, reopen the SAME database file.
    store.close();

    const after = reopen();
    try {
      const list = after.listJobs(OWNER);
      assert.equal(list.length, 1, 'the owner still sees exactly their history');
      const restored = after.getJob(job.id, OWNER);
      assert.ok(restored, 'the completed job is still readable by its owner');
      assert.equal(restored.status, JOB_STATUS.COMPLETED);
      assert.equal(restored.error, null, 'a completed job never carries an error');
      assert.equal(restored.outputs.length, 1);
      assert.equal(restored.outputs[0].mime, 'image/png', 'MIME survives the restart');
      assert.equal(restored.outputs[0].bytes, 14005, 'byte count survives the restart');
      assert.deepEqual(
        restored.outputs[0].meta,
        { model: '@cf/black-forest-labs/flux-1-schnell', size: '1024x1024' },
        'measured dimensions and real model survive the restart'
      );
      // Owner scoping is part of the same persisted state — reopening must
      // not weaken it.
      assert.equal(after.getJob(job.id, OTHER), undefined, 'owner scoping survives the reopen');
      assert.equal(after.listJobs(OTHER).length, 0);
    } finally {
      after.close();
    }
  });
});
