// Orbit Agents — Express router.
// Mounted by server.mjs at /api/orbit. Dependencies are injected so tests can
// mount the same router with a temp database and fake model access.
// Execution itself never happens inside these routes — the worker process owns
// that. Routes only create, inspect, start, and cancel tasks.
//
// Access model: any session (signed-in account or guest, no developer account
// needed) can use Orbit. Every task is owner-scoped, so each visitor sees only
// their own research tasks. Orbit performs WEB research only — this router has
// no capability to list, read, or attach project files; a `files` field in a
// request body is ignored outright.

import express from 'express';
import { DIRECT_ANSWER_SYSTEM_PROMPT, INTENT, assessIntent, isResearchIntent } from './intent.mjs';
import { orbitNotConfiguredError, ORBIT_MODEL_ID } from './model.mjs';
import { proposePlan } from './planner.mjs';
import { EVENT_TYPES, MAX_GOAL_LENGTH, TASK_STATUS, validateGoal } from './taskContract.mjs';

const TASK_ID_PATTERN = /^[a-f0-9-]{36}$/i;
const wrap = (handler) => (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);

const toApiTask = (task) => task && ({
  id: task.id,
  goal: task.goal,
  // Derived, never stored: the same pure classifier the creation route uses,
  // so the overview can explain WHY this task exists without a schema change
  // and without ever rewriting the user's original input.
  intent: assessIntent(task.goal),
  status: task.status,
  plan: task.plan,
  error: task.error,
  reportMarkdown: task.reportMarkdown,
  sources: task.sources,
  claims: task.claims,
  createdAt: task.createdAt,
  updatedAt: task.updatedAt,
  startedAt: task.startedAt,
  finishedAt: task.finishedAt,
  attempt: task.attempt,
  maxAttempts: task.maxAttempts
});

export const createOrbitRouter = ({
  store,
  generate,
  // Resolves an owner identity for requests that have no session yet. server.mjs
  // injects auth.ensureGuest, which issues a guest cookie on first contact;
  // accounts and existing guests never reach this fallback.
  ensureOwner = (request) => request.auth?.ownerKey || null
}) => {
  const router = express.Router();

  // Resolve the owner once per request. Signed-in accounts keep their raw user
  // id (stable across sessions); everyone else gets a guest owner key. With no
  // identity available at all, Orbit stays closed. Only real task routes take
  // this gate: any other path (including a probe for the removed /files
  // endpoint) falls straight through to a plain 404, whoever is asking.
  const TASK_ROUTE = /^\/tasks(?:\/|$)/;
  router.use((request, response, next) => {
    if (!TASK_ROUTE.test(request.path)) return next();
    const ownerId = request.auth?.user?.id || ensureOwner(request, response);
    if (!ownerId) return response.status(401).json({ error: 'A session is required to use Orbit.' });
    request.orbitOwnerId = ownerId;
    return next();
  });

  const loadTask = (request, response) => {
    const id = String(request.params.id || '');
    if (!TASK_ID_PATTERN.test(id)) {
      response.status(400).json({ error: 'Invalid task identifier.' });
      return null;
    }
    const task = store.getTask(id, request.orbitOwnerId);
    if (!task) {
      response.status(404).json({ error: 'Task not found.' });
      return null;
    }
    return task;
  };

  router.get('/tasks', wrap(async (request, response) => {
    response.json({ tasks: store.listTasks(request.orbitOwnerId).map(toApiTask) });
  }));

  // Two outcomes from one input, decided BEFORE any planning work:
  //
  //   mode:'research' -> the existing flow (plan -> review -> start), with the
  //                      assessed intent attached so the overview can explain
  //                      why research was chosen;
  //   mode:'direct'   -> no task row, no plan, no searches, no citations. The
  //                      model answers from its own knowledge and the response
  //                      is returned inline.
  //
  // The 10-character research-goal floor is NOT applied to a pure social
  // message: "Hi." is not a malformed research goal, it is a greeting. Every
  // other input still goes through validateGoal unchanged, so the existing
  // validation contract (and 'short' -> 400) is preserved exactly.
  router.post('/tasks', wrap(async (request, response) => {
    const rawGoal = String(request.body?.goal ?? '').trim();
    if (!rawGoal) return response.status(400).json({ error: 'Please enter a message or a research goal.' });
    if (rawGoal.length > MAX_GOAL_LENGTH) {
      return response.status(400).json({ error: `The research goal must be ${MAX_GOAL_LENGTH} characters or fewer.` });
    }

    const intent = assessIntent(rawGoal);
    const validation = intent.kind === INTENT.CONVERSATION ? { ok: true, goal: rawGoal } : validateGoal(rawGoal);
    if (!validation.ok) return response.status(400).json({ error: validation.error });

    // Non-research input: answer directly. Honest failures only — no plan, no
    // task, no fallback wording that could look like research happened.
    if (!isResearchIntent(intent)) {
      if (typeof generate !== 'function') {
        const error = orbitNotConfiguredError();
        return response.status(error.status).json({ code: error.code, error: error.message });
      }
      let answer;
      try {
        const result = await generate([
          { role: 'system', content: DIRECT_ANSWER_SYSTEM_PROMPT },
          { role: 'user', content: validation.goal }
        ]);
        answer = String(result?.text || '').trim();
      } catch (error) {
        const status = Number.isFinite(error?.status) ? error.status : 502;
        return response.status(status).json({
          code: error?.code || 'ORBIT_ANSWER_FAILED',
          error: error?.message || 'Orbit could not generate a response right now.'
        });
      }
      if (!answer) {
        return response.status(502).json({ code: 'ORBIT_ANSWER_FAILED', error: 'The model returned an empty response.' });
      }
      return response.json({ mode: 'direct', intent, answer, model: ORBIT_MODEL_ID });
    }

    const planned = await proposePlan({ goal: validation.goal, generate });
    if (!planned.ok) return response.status(400).json({ error: planned.error });

    // Web research only: no project file can ever be attached to a task, and
    // any `files` field a client sends is ignored without being read.
    const task = store.createTask({ ownerId: request.orbitOwnerId, goal: validation.goal, plan: planned.plan });
    store.appendEvent(task.id, EVENT_TYPES.PLANNED, `Proposed plan ready (${planned.plan.source === 'model' ? 'drafted by the model' : 'standard fallback plan'}).`, {
      queries: planned.plan.queries,
      steps: planned.plan.steps
    });
    return response.status(201).json({
      mode: 'research',
      intent,
      task: toApiTask(store.getTask(task.id, request.orbitOwnerId)),
      plan: planned.plan
    });
  }));

  router.post('/tasks/:id/start', wrap(async (request, response) => {
    const task = loadTask(request, response);
    if (!task) return undefined;
    if (task.status !== TASK_STATUS.PLANNED) {
      return response.status(409).json({ error: `Only a freshly planned task can start. This task is ${task.status}.` });
    }
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    store.appendEvent(task.id, EVENT_TYPES.QUEUED, 'Plan approved. Queued for the local worker.');
    return response.json({ task: toApiTask(store.getTask(task.id, request.orbitOwnerId)) });
  }));

  router.post('/tasks/:id/cancel', wrap(async (request, response) => {
    const task = loadTask(request, response);
    if (!task) return undefined;
    const result = store.cancelTask(task.id);
    if (!result.ok) return response.status(409).json({ error: result.error });
    return response.json({ task: toApiTask(result.task) });
  }));

  router.get('/tasks/:id', wrap(async (request, response) => {
    const task = loadTask(request, response);
    if (!task) return undefined;
    const after = Number(request.query.after);
    const events = store.getEvents(task.id, Number.isFinite(after) ? after : 0);
    // ?chunks=0 drops the streamed-draft rows for background polls (the card
    // stage line never needs draft text), keeping the payload small. The open
    // task always receives them — that is how a refresh restores the draft.
    const visible = request.query.chunks === '0'
      ? events.filter((event) => event.type !== EVENT_TYPES.REPORT_CHUNK)
      : events;
    return response.json({
      task: toApiTask(store.getTask(task.id, request.orbitOwnerId)),
      events: visible,
      report: task.status === TASK_STATUS.COMPLETED ? task.reportMarkdown : null
    });
  }));

  // Deliberately no /files endpoint: Orbit cannot list or read project files.
  // Any probe (including legacy bookmarks) falls through to a plain 404.

  return router;
};
