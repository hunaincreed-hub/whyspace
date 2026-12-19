// Orbit Agents — worker tests: claim/execute/complete flow, failure mapping,
// cancellation, and crash recovery, all independent of any browser or server.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskStore } from './store.mjs';
import { createWorker } from './worker.mjs';
import { TASK_STATUS, DEFAULT_MAX_ATTEMPTS } from './taskContract.mjs';

const plan = { queries: ['q'], steps: ['s'], source: 'fallback', notes: null };
const SOURCES = [{ title: 'T', url: 'https://example.com/a', publisher: 'E', domain: 'example.com', publishedAt: null, snippet: 'evidence' }];
const REPORT = '## Summary\nFinding one [1].\n\n## Findings\nA second finding from the same source [1].\n\n## Sources\n[1] https://example.com/a';

const setup = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-worker-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  const queueTask = (goal = 'A valid research goal for testing') => {
    const task = store.createTask({ goal, plan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    return task;
  };
  const deps = {
    store,
    search: async () => ({ status: 'SEARCH_SUCCESS', sources: SOURCES }),
    generate: async () => ({ text: REPORT }),
    healthCheck: async () => ({ status: 'ONLINE' }),
    retryDelayMs: 1
  };
  return { dir, store, queueTask, deps };
};

test('runOnce claims a queued task, executes it, and saves the report', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    const worker = createWorker({ ...deps, owner: 'worker-a' });
    const worked = await worker.runOnce();
    assert.equal(worked.id, task.id);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.ok(done.reportMarkdown.includes('Finding one [1].'), 'original report text survives');
    assert.ok(done.reportMarkdown.includes('1. [T](https://example.com/a)'), 'canonical source list appended');
    assert.equal(done.attempt, 1);
    assert.equal(done.leaseOwner, null);
    assert.equal(await worker.runOnce(), null, 'nothing else to claim');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a crashing run is mapped to failed with the real error', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    const worker = createWorker({ ...deps, owner: 'worker-a', generate: async () => { throw new Error('model exploded'); } });
    await worker.runOnce();
    const failed = store.getTask(task.id);
    assert.equal(failed.status, TASK_STATUS.FAILED);
    assert.match(failed.error, /model exploded/);
    assert.equal(failed.reportMarkdown, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('mid-run cancellation ends as cancelled, not failed', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    const worker = createWorker({
      ...deps,
      owner: 'worker-a',
      search: async () => {
        store.cancelTask(task.id);
        return { status: 'SEARCH_SUCCESS', sources: SOURCES };
      }
    });
    await worker.runOnce();
    assert.equal(store.getTask(task.id).status, TASK_STATUS.CANCELLED);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a task cancelled while queued is never claimed', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    store.cancelTask(task.id);
    const worker = createWorker({ ...deps, owner: 'worker-a' });
    assert.equal(await worker.runOnce(), null);
    assert.equal(store.getTask(task.id).status, TASK_STATUS.CANCELLED);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a crashed lease is recovered and re-run by the next worker', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    // Worker A claims with a 1ms lease and "crashes" (never completes).
    const claimOnly = createWorker({ ...deps, owner: 'worker-a', search: async () => new Promise(() => {}) });
    const leased = store.claimNext('worker-a', { leaseMs: 1 });
    assert.equal(leased.status, TASK_STATUS.RUNNING);
    void claimOnly;
    const deadline = Date.now() + 2000;
    while (store.getTask(task.id).leaseExpiresAt >= Date.now() && Date.now() < deadline) { /* wait for lease expiry */ }
    const workerB = createWorker({ ...deps, owner: 'worker-b' });
    const worked = await workerB.runOnce();
    assert.equal(worked.id, task.id);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.equal(done.attempt, 2, 'the re-run increments the attempt counter');
    const types = store.getEvents(task.id, 0).map((event) => event.type);
    assert.ok(types.includes('recovered'), 'recovery must be reported as progress');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('recovery never reports a false completion when attempts are exhausted', async () => {
  const { dir, store, queueTask, deps } = setup();
  try {
    const task = queueTask();
    store.updateTask(task.id, {
      status: TASK_STATUS.RUNNING,
      attempt: DEFAULT_MAX_ATTEMPTS,
      leaseOwner: 'worker-dead',
      leaseExpiresAt: Date.now() - 1
    });
    const worker = createWorker({ ...deps, owner: 'worker-b' });
    assert.equal(await worker.runOnce(), null, 'nothing claimable after recovery gives up');
    const dead = store.getTask(task.id);
    assert.equal(dead.status, TASK_STATUS.FAILED);
    assert.equal(dead.reportMarkdown, null);
    assert.match(dead.error, /without finishing/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
