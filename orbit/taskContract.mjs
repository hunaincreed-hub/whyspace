// Orbit Agents — shared task contract.
//
// HYBRID EXECUTION PREPARATION (Phase 1 implements LOCAL execution only):
// A "worker" is anything that can execute this contract against the task store:
//   claim(owner)  -> leased task or null
//   complete(id, {reportMarkdown, sources})
//   fail(id, error)
//   isCancelled(id) -> boolean (checked between steps)
// LocalWorker (orbit/worker.mjs + orbit/executor.mjs) implements it in-process
// with the SQLite store. A future remote worker can implement the same
// operations over an API without changing tasks, events, or the frontend.
// No remote execution, deployment, or file transmission exists in Phase 1.

export const TASK_STATUS = Object.freeze({
  PLANNED: 'planned',
  QUEUED: 'queued',
  RUNNING: 'running',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

export const TERMINAL_STATUSES = Object.freeze([
  TASK_STATUS.COMPLETED,
  TASK_STATUS.FAILED,
  TASK_STATUS.CANCELLED
]);

export const EVENT_TYPES = Object.freeze({
  CREATED: 'created',
  QUEUED: 'queued',
  STARTED: 'started',
  PLANNING: 'planning',
  PLANNED: 'planned',
  SEARCHING: 'searching',
  SEARCHED: 'searched',
  FETCHING: 'fetching',
  FETCHED: 'fetched',
  REVIEWING: 'reviewing',
  WRITING: 'writing',
  VALIDATING: 'validating',
  // Phase 10 — a BOUNDED batch of streamed draft text (never one row per
  // token). data = { attempt, draft, seq, text }; the frontend assembles the
  // live draft from these in seq order and deduplicates on seq.
  REPORT_CHUNK: 'report_chunk',
  RECOVERED: 'recovered',
  COMPLETED: 'completed',
  FAILED: 'failed',
  CANCELLED: 'cancelled'
});

export const MAX_GOAL_LENGTH = 1000;
export const MIN_GOAL_LENGTH = 10;
export const MAX_SEARCH_QUERIES = 4;
export const MAX_FOLLOWUP_QUERIES = 2;      // bounded follow-up searches for unanswered subquestions
export const MAX_EVIDENCE_SOURCES = 12;
export const MAX_FETCH_PAGES = 8;           // pages retrieved per task (bounded download budget)
export const FETCH_TIMEOUT_MS = 8_000;      // per-page deadline
export const MAX_PAGE_TEXT_CHARS = 6_000;   // extracted article text kept per page as evidence
export const DEFAULT_MAX_ATTEMPTS = 3;
export const LEASE_DURATION_MS = 30_000;

export const validateGoal = (goal) => {
  const trimmed = String(goal ?? '').trim();
  if (trimmed.length < MIN_GOAL_LENGTH) return { ok: false, error: `A research goal needs at least ${MIN_GOAL_LENGTH} characters.` };
  if (trimmed.length > MAX_GOAL_LENGTH) return { ok: false, error: `The research goal must be ${MAX_GOAL_LENGTH} characters or fewer.` };
  return { ok: true, goal: trimmed };
};

export const isTerminal = (status) => TERMINAL_STATUSES.includes(status);
