// Orbit Agents — router tests: the real Express router over real HTTP on a
// random port, with a temp database and a fake model (no worker involved).
//
// What these tests pin down for the published build:
//   - any session can use Orbit (no developer account anywhere in the flow);
//   - every task is owner-scoped: you see only your own tasks;
//   - there is NO /files endpoint — nobody can list or read project files;
//   - a `files` body field is ignored outright, never attached, never echoed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskStore } from './store.mjs';
import { createOrbitRouter } from './router.mjs';
import { EVENT_TYPES, TASK_STATUS } from './taskContract.mjs';

const MODEL_PLAN_JSON = '{"queries":["orbit research query one"],"steps":["Search the web","Evaluate sources","Write cited report"]}';

// Mirrors server.mjs: `x-test-owner` plays the role of a signed-in account id,
// and the injected ensureOwner plays the role of auth.ensureGuest for requests
// with no session. Pass ensureOwner: () => null to model a server where no
// identity can be resolved at all.
const startTestServer = async ({ ensureOwner = () => 'guest-owner' } = {}) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-router-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  const app = express();
  app.use(express.json({ limit: '100kb' }));
  app.use((request, response, next) => {
    const owner = request.headers['x-test-owner'];
    request.auth = owner ? { user: { id: owner }, isDeveloper: false } : { user: null, isDeveloper: false };
    next();
  });
  app.use('/api/orbit', createOrbitRouter({
    store,
    generate: async () => ({ text: MODEL_PLAN_JSON }),
    ensureOwner
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/orbit`;
  return {
    base, store, server, dir,
    close: () => {
      server.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
};

const post = (base, endpoint, body, headers = {}) => fetch(`${base}${endpoint}`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', ...headers },
  body: JSON.stringify(body)
});

test('task lifecycle over HTTP: create, plan, start, cancel, inspect', async () => {
  const ctx = await startTestServer();
  try {
    const created = await post(ctx.base, '/tasks', { goal: 'How do orbit agents schedule research?' }, { 'x-test-owner': 'owner-a' });
    assert.equal(created.status, 201);
    const payload = await created.json();
    assert.equal(payload.task.status, TASK_STATUS.PLANNED);
    assert.equal(payload.plan.source, 'model');
    assert.deepEqual(payload.plan.queries, ['orbit research query one']);
    assert.equal('files' in payload.task, false, 'the API never exposes a files field');
    const id = payload.task.id;

    // Plan event + creation event exist.
    const initial = await fetch(`${ctx.base}/tasks/${id}?after=0`, { headers: { 'x-test-owner': 'owner-a' } });
    assert.equal(initial.status, 200);
    const initialPayload = await initial.json();
    assert.ok(initialPayload.events.some((event) => event.type === 'created'));
    assert.ok(initialPayload.events.some((event) => event.type === 'planned'));
    assert.equal(initialPayload.report, null);

    // Start once: queued. Start twice: honest 409.
    const started = await post(ctx.base, `/tasks/${id}/start`, {}, { 'x-test-owner': 'owner-a' });
    assert.equal(started.status, 200);
    assert.equal((await started.json()).task.status, TASK_STATUS.QUEUED);
    const again = await post(ctx.base, `/tasks/${id}/start`, {}, { 'x-test-owner': 'owner-a' });
    assert.equal(again.status, 409);

    // Cancel: cancelled. Cancel again: honest 409.
    const cancelled = await post(ctx.base, `/tasks/${id}/cancel`, {}, { 'x-test-owner': 'owner-a' });
    assert.equal(cancelled.status, 200);
    assert.equal((await cancelled.json()).task.status, TASK_STATUS.CANCELLED);
    const cancelAgain = await post(ctx.base, `/tasks/${id}/cancel`, {}, { 'x-test-owner': 'owner-a' });
    assert.equal(cancelAgain.status, 409);

    // Listing shows the task.
    const list = await (await fetch(`${ctx.base}/tasks`, { headers: { 'x-test-owner': 'owner-a' } })).json();
    assert.equal(list.tasks.length, 1);
    assert.equal(list.tasks[0].id, id);
  } finally {
    ctx.close();
  }
});

test('validation: bad goals and malformed ids; a files field is ignored', async () => {
  const ctx = await startTestServer();
  try {
    const shortGoal = await post(ctx.base, '/tasks', { goal: 'short' }, { 'x-test-owner': 'owner-a' });
    assert.equal(shortGoal.status, 400);

    // Any `files` payload is ignored outright — no validation error, no
    // attachment, no read of anything on disk. The task is created for web
    // research only.
    const sneaky = ['../../etc/passwd', '.env', 'server.mjs'];
    const created = await post(ctx.base, '/tasks', { goal: 'A perfectly valid research goal', files: sneaky }, { 'x-test-owner': 'owner-a' });
    assert.equal(created.status, 201);
    const task = (await created.json()).task;
    assert.equal('files' in task, false, 'files are not echoed back');
    const detail = await (await fetch(`${ctx.base}/tasks/${task.id}`, { headers: { 'x-test-owner': 'owner-a' } })).json();
    assert.equal('files' in detail.task, false, 'files never appear on task detail');

    const badId = await fetch(`${ctx.base}/tasks/not-a-uuid`, { headers: { 'x-test-owner': 'owner-a' } });
    assert.equal(badId.status, 400);
    const missing = await fetch(`${ctx.base}/tasks/00000000-0000-0000-0000-000000000000`, { headers: { 'x-test-owner': 'owner-a' } });
    assert.equal(missing.status, 404);
  } finally {
    ctx.close();
  }
});

test('no developer account is needed: accounts and guests both get in, and tasks are owner-scoped', async () => {
  const ctx = await startTestServer();
  try {
    // An ordinary signed-in account (no developer role) creates a task...
    const created = await post(ctx.base, '/tasks', { goal: 'A perfectly valid research goal' }, { 'x-test-owner': 'member-1' });
    assert.equal(created.status, 201);
    const id = (await created.json()).task.id;

    // ...an anonymous request works too — the injected guest fallback resolves
    // its identity exactly like auth.ensureGuest does in server.mjs.
    const guestCreated = await post(ctx.base, '/tasks', { goal: 'Another perfectly valid research goal' });
    assert.equal(guestCreated.status, 201);
    const guestId = (await guestCreated.json()).task.id;

    // Owner scoping: each identity sees only its own tasks.
    const memberList = await (await fetch(`${ctx.base}/tasks`, { headers: { 'x-test-owner': 'member-1' } })).json();
    assert.deepEqual(memberList.tasks.map((task) => task.id), [id]);
    const otherList = await (await fetch(`${ctx.base}/tasks`, { headers: { 'x-test-owner': 'member-2' } })).json();
    assert.deepEqual(otherList.tasks, [], 'another account sees no tasks');
    const guestList = await (await fetch(`${ctx.base}/tasks`)).json();
    assert.deepEqual(guestList.tasks.map((task) => task.id), [guestId], 'the guest sees only its own task');

    // Cross-owner reads and actions are 404, not 403 — Orbit does not leak
    // that the other owner's task exists.
    const crossRead = await fetch(`${ctx.base}/tasks/${id}`, { headers: { 'x-test-owner': 'member-2' } });
    assert.equal(crossRead.status, 404);
    const crossStart = await post(ctx.base, `/tasks/${id}/start`, {}, { 'x-test-owner': 'member-2' });
    assert.equal(crossStart.status, 404);
    const guestCrossRead = await fetch(`${ctx.base}/tasks/${id}`);
    assert.equal(guestCrossRead.status, 404);
  } finally {
    ctx.close();
  }
});

test('the /files endpoint does not exist for anyone', async () => {
  const ctx = await startTestServer();
  try {
    const identities = [
      { 'x-test-owner': 'member-1' },
      { 'x-test-owner': 'developer@example.test', 'X-Whyspace-Role': 'developer' },
      {}
    ];
    for (const headers of identities) {
      for (const endpoint of ['/files', '/files?path=', '/files?path=..', '/files?path=data']) {
        const get = await fetch(`${ctx.base}${endpoint}`, { headers });
        assert.equal(get.status, 404, `GET ${endpoint} must 404`);
        const postProbe = await post(ctx.base, endpoint, { path: '.' }, headers);
        assert.equal(postProbe.status, 404, `POST ${endpoint} must 404`);
      }
    }
  } finally {
    ctx.close();
  }
});

test('a conversational message is answered directly and never becomes a task', async () => {
  const ctx = await startTestServer();
  try {
    // Social message: answered from the model's own knowledge, no task row,
    // no plan, no sources. This is what stops "hi" from launching a research
    // run with 12 sources.
    const greeted = await post(ctx.base, '/tasks', { goal: 'Hi there, how are you?' }, { 'x-test-owner': 'owner-a' });
    assert.equal(greeted.status, 200, 'a direct answer is 200, not 201 Created');
    const direct = await greeted.json();
    assert.equal(direct.mode, 'direct');
    assert.equal(typeof direct.answer, 'string');
    assert.equal('task' in direct, false, 'no task is created for a conversation');
    assert.equal('plan' in direct, false, 'no plan is proposed for a conversation');
    assert.ok(direct.intent, 'the assessment that decided this is reported back');

    // A greeting below the normal 10-character floor is still answerable —
    // the length rule exists to stop junk GOALS, not to block "Hi."
    const tiny = await post(ctx.base, '/tasks', { goal: 'Hi.' }, { 'x-test-owner': 'owner-a' });
    assert.equal(tiny.status, 200);
    assert.equal((await tiny.json()).mode, 'direct');

    // ...but a short non-conversational goal is still rejected.
    const junk = await post(ctx.base, '/tasks', { goal: 'short' }, { 'x-test-owner': 'owner-a' });
    assert.equal(junk.status, 400);

    // Nothing at all was written to the task list.
    const list = await (await fetch(`${ctx.base}/tasks`, { headers: { 'x-test-owner': 'owner-a' } })).json();
    assert.deepEqual(list.tasks, []);

    // A research goal still takes the task path (201 + plan).
    const researched = await post(ctx.base, '/tasks', { goal: 'A perfectly valid research goal with sources' }, { 'x-test-owner': 'owner-a' });
    assert.equal(researched.status, 201);
    const payload = await researched.json();
    assert.equal(payload.mode, 'research');
    assert.ok(payload.task);
    assert.ok(payload.plan);
  } finally {
    ctx.close();
  }
});

test('with no identity available at all, Orbit stays closed', async () => {
  const ctx = await startTestServer({ ensureOwner: () => null });
  try {
    assert.equal((await fetch(`${ctx.base}/tasks`)).status, 401);
    assert.equal((await post(ctx.base, '/tasks', { goal: 'A perfectly valid research goal' })).status, 401);
    assert.equal((await fetch(`${ctx.base}/files`)).status, 404, 'a 404, never a listing, even when closed');
  } finally {
    ctx.close();
  }
});

// --- Phase 10: streamed draft rows over the same event store ----------------
test('streamed draft chunks reach the owner, stay out of background polls, and never cross owners (Phase 10)', async () => {
  const ctx = await startTestServer();
  try {
    const created = await post(ctx.base, '/tasks', { goal: 'A perfectly valid research goal' }, { 'x-test-owner': 'owner-a' });
    const id = (await created.json()).task.id;

    // Exactly what the executor persists while the model streams.
    ctx.store.appendEvent(id, EVENT_TYPES.WRITING, 'Writing the cited report...', { attempt: 1, draft: 1 });
    ctx.store.appendEvent(id, EVENT_TYPES.REPORT_CHUNK, 'Draft 1 streamed text (part 1).', { attempt: 1, draft: 1, seq: 1, text: '## Answer\n' });
    ctx.store.appendEvent(id, EVENT_TYPES.REPORT_CHUNK, 'Draft 1 streamed text (part 2).', { attempt: 1, draft: 1, seq: 2, text: 'Claim [1].' });

    // Default detail fetch (what the OPEN task polls): chunks included, in
    // order, so a refresh rebuilds the exact draft.
    const open = await (await fetch(`${ctx.base}/tasks/${id}?after=0`, { headers: { 'x-test-owner': 'owner-a' } })).json();
    const chunkRows = open.events.filter((event) => event.type === 'report_chunk');
    assert.equal(chunkRows.length, 2, 'the open task receives the streamed draft');
    assert.deepEqual(chunkRows.map((event) => event.data.seq), [1, 2]);
    assert.equal(chunkRows.map((event) => event.data.text).join(''), '## Answer\nClaim [1].');
    assert.ok(open.events.some((event) => event.type === 'writing'), 'the timeline events are untouched');

    // ?chunks=0 (background card polls): same store, draft rows filtered out.
    const background = await (await fetch(`${ctx.base}/tasks/${id}?after=0&chunks=0`, { headers: { 'x-test-owner': 'owner-a' } })).json();
    assert.ok(background.events.length > 0, 'the progress timeline still arrives');
    assert.ok(!background.events.some((event) => event.type === 'report_chunk'), 'background polls never carry draft text');
    assert.ok(background.events.some((event) => event.type === 'writing'));

    // Owner isolation applies to chunk-bearing detail reads too: another
    // identity gets 404, never the draft text.
    const crossRead = await fetch(`${ctx.base}/tasks/${id}?after=0`, { headers: { 'x-test-owner': 'owner-b' } });
    assert.equal(crossRead.status, 404);
    const guestCross = await fetch(`${ctx.base}/tasks/${id}?after=0&chunks=0`);
    assert.equal(guestCross.status, 404);
  } finally {
    ctx.close();
  }
});
