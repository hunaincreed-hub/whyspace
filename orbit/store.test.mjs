// Orbit Agents — task store tests: creation, persistence, transitions,
// progress events, cancellation, failure, leasing, and crash recovery.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskStore } from './store.mjs';
import { TASK_STATUS } from './taskContract.mjs';

const withStore = (fn) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-store-'));
  const dbPath = path.join(dir, 'orbit.db');
  const store = createTaskStore({ dbPath });
  try {
    return fn({ store, dbPath, dir });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
};

const samplePlan = { queries: ['q1', 'q2'], steps: ['step 1', 'step 2'], source: 'model', notes: null };

test('createTask persists a planned task with a creation event', () => {
  withStore(({ store }) => {
    // `files` is a legacy column kept only so rows written before the file
    // capability was removed still load; the router never passes it.
    const task = store.createTask({ goal: 'Compare solar and wind costs', plan: samplePlan, files: [{ path: 'notes.md', name: 'notes.md', size: 4, content: 'ab\n' }] });
    assert.equal(task.status, TASK_STATUS.PLANNED);
    assert.deepEqual(task.plan, samplePlan);
    assert.equal(task.files[0].path, 'notes.md');
    const events = store.getEvents(task.id, 0);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, 'created');
  });
});

test('task state survives closing and reopening the database', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-reopen-'));
  const dbPath = path.join(dir, 'orbit.db');
  let taskId;
  {
    const store = createTaskStore({ dbPath });
    const task = store.createTask({ goal: 'Persisted research goal here', plan: samplePlan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    store.appendEvent(task.id, 'searching', 'Searching 2 queries...', { count: 2 });
    taskId = task.id;
    store.close();
  }
  {
    const store = createTaskStore({ dbPath });
    const task = store.getTask(taskId);
    assert.equal(task.status, TASK_STATUS.QUEUED);
    assert.equal(task.goal, 'Persisted research goal here');
    assert.equal(store.getEvents(taskId, 0).length, 2);
    store.close();
  }
  rmSync(dir, { recursive: true, force: true });
});

test('progress events are appended incrementally', () => {
  withStore(({ store }) => {
    const task = store.createTask({ goal: 'Incremental progress tracking', plan: samplePlan });
    const first = store.appendEvent(task.id, 'searched', 'Collected 5 sources.');
    const second = store.appendEvent(task.id, 'writing', 'Writing report...');
    const all = store.getEvents(task.id, 0);
    assert.equal(all.length, 3);
    const incremental = store.getEvents(task.id, first.id);
    assert.equal(incremental.length, 1);
    assert.equal(incremental[0].id, second.id);
    assert.equal(store.getEvents(task.id, second.id).length, 0);
  });
});

test('claimNext leases a queued task exactly once and bumps the attempt', () => {
  withStore(({ store }) => {
    const task = store.createTask({ goal: 'Lease claim behavior', plan: samplePlan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    const claimed = store.claimNext('worker-a');
    assert.equal(claimed.id, task.id);
    assert.equal(claimed.status, TASK_STATUS.RUNNING);
    assert.equal(claimed.attempt, 1);
    assert.equal(claimed.leaseOwner, 'worker-a');
    assert.equal(store.claimNext('worker-b'), null);
    assert.equal(store.heartbeat(task.id, 'worker-a'), true);
    assert.equal(store.heartbeat(task.id, 'worker-b'), false);
  });
});

test('completeTask saves the report and refuses to overwrite a cancelled task', () => {
  withStore(({ store }) => {
    const task = store.createTask({ goal: 'Completion semantics check', plan: samplePlan });
    const claims = [{ section: 'answer', text: 'Done.', status: 'supported', citations: [1], score: 0.9 }];
    const completed = store.completeTask(task.id, { reportMarkdown: '## Summary\nDone.', sources: [{ url: 'https://example.com/a', title: 'A' }], claims });
    assert.equal(completed.status, TASK_STATUS.COMPLETED);
    assert.equal(completed.reportMarkdown, '## Summary\nDone.');
    assert.equal(completed.sources.length, 1);
    assert.deepEqual(completed.claims, claims, 'structured claim statuses survive the round trip');
    assert.equal(store.getTask(task.id).claims[0].status, 'supported');
    assert.equal(completed.leaseOwner, null);
    // A cancelled task can never flip to completed (no false completion).
    const second = store.createTask({ goal: 'Second task stays cancelled', plan: samplePlan });
    store.cancelTask(second.id);
    const late = store.completeTask(second.id, { reportMarkdown: 'late report', sources: [] });
    assert.equal(late.status, TASK_STATUS.CANCELLED);
    assert.equal(late.reportMarkdown, null);
  });
});

test('failTask records the error and never overwrites a completed task', () => {
  withStore(({ store }) => {
    const task = store.createTask({ goal: 'Failure recording behavior', plan: samplePlan });
    const failed = store.failTask(task.id, new Error('model offline'));
    assert.equal(failed.status, TASK_STATUS.FAILED);
    assert.match(failed.error, /model offline/);
    const done = store.createTask({ goal: 'Completed task stays completed', plan: samplePlan });
    store.completeTask(done.id, { reportMarkdown: 'ok', sources: [] });
    const attempt = store.failTask(done.id, new Error('late failure'));
    assert.equal(attempt.status, TASK_STATUS.COMPLETED);
  });
});

test('cancelTask cancels non-terminal tasks and reports honestly otherwise', () => {
  withStore(({ store }) => {
    const planned = store.createTask({ goal: 'Cancel while planned', plan: samplePlan });
    assert.equal(store.cancelTask(planned.id).ok, true);
    assert.equal(store.getTask(planned.id).status, TASK_STATUS.CANCELLED);
    assert.equal(store.isCancelled(planned.id), true);
    const done = store.createTask({ goal: 'Cancel after completion', plan: samplePlan });
    store.completeTask(done.id, { reportMarkdown: 'r', sources: [] });
    const result = store.cancelTask(done.id);
    assert.equal(result.ok, false);
    assert.match(result.error, /already completed/);
    assert.equal(store.cancelTask('00000000-0000-0000-0000-000000000000').ok, false);
  });
});

test('recovery re-queues a crashed task and fails it honestly when attempts are exhausted', () => {
  withStore(({ store }) => {
    // Crashed worker: running with an expired lease, attempts remaining.
    const crashed = store.createTask({ goal: 'Recover a crashed run', plan: samplePlan });
    store.updateTask(crashed.id, { status: TASK_STATUS.QUEUED });
    const claimed = store.claimNext('worker-crashed', { leaseMs: 1 });
    assert.equal(claimed.status, TASK_STATUS.RUNNING);
    const deadline = Date.now() + 2000;
    while (store.getTask(crashed.id).leaseExpiresAt >= Date.now() && Date.now() < deadline) { /* wait for lease expiry */ }
    const recovered = store.recoverStale({ owner: 'worker-next' });
    assert.equal(recovered.length, 1);
    const task = store.getTask(crashed.id);
    assert.equal(task.status, TASK_STATUS.QUEUED);
    assert.equal(task.leaseOwner, null);
    assert.match(task.recoveryNote, /stopped responding/);
    const events = store.getEvents(crashed.id, 0);
    assert.ok(events.some((event) => event.type === 'recovered'));

    // Attempts exhausted: recovery must fail, never complete.
    const exhausted = store.createTask({ goal: 'Exhausted attempts behavior', plan: samplePlan });
    store.updateTask(exhausted.id, { status: TASK_STATUS.RUNNING, attempt: exhausted.maxAttempts, leaseOwner: 'worker-dead', leaseExpiresAt: Date.now() - 1 });
    store.recoverStale({});
    const dead = store.getTask(exhausted.id);
    assert.equal(dead.status, TASK_STATUS.FAILED);
    assert.match(dead.error, /without finishing/);
    assert.equal(dead.reportMarkdown, null);
  });
});
