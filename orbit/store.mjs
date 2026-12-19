// Orbit Agents — SQLite task store (node:sqlite, built into Node 24+).
// One DatabaseSync connection per process; WAL + busy_timeout allow the
// Express server and the worker process to share data/orbit.db safely.

import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import {
  TASK_STATUS,
  EVENT_TYPES,
  DEFAULT_MAX_ATTEMPTS,
  LEASE_DURATION_MS,
  isTerminal
} from './taskContract.mjs';

const TASK_COLUMNS = new Set([
  'goal', 'status', 'error', 'report_md', 'sources_json', 'claims_json', 'plan_json', 'files_json',
  'started_at', 'finished_at', 'attempt', 'max_attempts', 'lease_owner', 'lease_expires_at', 'recovery_note'
]);

const COLUMN_ALIASES = {
  reportMd: 'report_md',
  sourcesJson: 'sources_json',
  claimsJson: 'claims_json',
  claims: 'claims_json',
  planJson: 'plan_json',
  filesJson: 'files_json',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  maxAttempts: 'max_attempts',
  leaseOwner: 'lease_owner',
  leaseExpiresAt: 'lease_expires_at'
};

const parseJsonColumn = (value, fallback) => {
  if (value == null) return fallback;
  try { return JSON.parse(value); } catch { return fallback; }
};

const rowToTask = (row) => row && ({
  id: row.id,
  ownerId: row.owner_id ?? null,
  goal: row.goal,
  status: row.status,
  plan: parseJsonColumn(row.plan_json, null),
  files: parseJsonColumn(row.files_json, []),
  error: row.error ?? null,
  reportMarkdown: row.report_md ?? null,
  sources: parseJsonColumn(row.sources_json, []),
  claims: parseJsonColumn(row.claims_json, []),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  startedAt: row.started_at ?? null,
  finishedAt: row.finished_at ?? null,
  attempt: row.attempt ?? 0,
  maxAttempts: row.max_attempts ?? DEFAULT_MAX_ATTEMPTS,
  leaseOwner: row.lease_owner ?? null,
  leaseExpiresAt: row.lease_expires_at ?? null,
  recoveryNote: row.recovery_note ?? null
});

const rowToEvent = (row) => ({
  id: row.id,
  taskId: row.task_id,
  ts: row.ts,
  type: row.type,
  message: row.message,
  data: parseJsonColumn(row.data_json, null)
});

export const createTaskStore = ({ dbPath }) => {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS orbit_tasks (
      id TEXT PRIMARY KEY,
      owner_id TEXT,
      goal TEXT NOT NULL,
      status TEXT NOT NULL,
      plan_json TEXT,
      files_json TEXT NOT NULL DEFAULT '[]',
      error TEXT,
      report_md TEXT,
      sources_json TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      attempt INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_ATTEMPTS},
      lease_owner TEXT,
      lease_expires_at INTEGER,
      recovery_note TEXT
    );
    CREATE TABLE IF NOT EXISTS orbit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_id TEXT NOT NULL,
      ts INTEGER NOT NULL,
      type TEXT NOT NULL,
      message TEXT NOT NULL,
      data_json TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_orbit_events_task ON orbit_events(task_id, id);
    CREATE INDEX IF NOT EXISTS idx_orbit_tasks_status ON orbit_tasks(status, created_at);
  `);
  // Phase 1.2 migration: structured claim verification statuses. Existing
  // databases keep all history — this only adds one nullable column.
  try {
    db.exec('ALTER TABLE orbit_tasks ADD COLUMN claims_json TEXT');
  } catch {
    /* column already exists */
  }
  try {
    db.exec('ALTER TABLE orbit_tasks ADD COLUMN owner_id TEXT');
    db.exec('CREATE INDEX IF NOT EXISTS idx_orbit_tasks_owner_created ON orbit_tasks(owner_id, created_at)');
  } catch {
    /* column already exists */
  }

  const statements = {
    insertTask: db.prepare(`INSERT INTO orbit_tasks (id, owner_id, goal, status, plan_json, files_json, created_at, updated_at, max_attempts)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`),
    selectTask: db.prepare('SELECT * FROM orbit_tasks WHERE id = ?'),
    selectTaskForOwner: db.prepare('SELECT * FROM orbit_tasks WHERE id = ? AND owner_id = ?'),
    listTasks: db.prepare('SELECT * FROM orbit_tasks ORDER BY created_at DESC LIMIT 200'),
    listTasksForOwner: db.prepare('SELECT * FROM orbit_tasks WHERE owner_id = ? ORDER BY created_at DESC LIMIT 200'),
    patchTask: db.prepare(''), // replaced below (dynamic columns)
    insertEvent: db.prepare('INSERT INTO orbit_events (task_id, ts, type, message, data_json) VALUES (?, ?, ?, ?, ?)'),
    selectEvents: db.prepare('SELECT * FROM orbit_events WHERE task_id = ? AND id > ? ORDER BY id ASC'),
    lastEventId: db.prepare('SELECT MAX(id) AS max_id FROM orbit_events WHERE task_id = ?'),
    claimCandidate: db.prepare(`SELECT id FROM orbit_tasks WHERE status = ?
      AND (lease_expires_at IS NULL OR lease_expires_at <= ?) ORDER BY created_at ASC LIMIT 1`),
    heartbeat: db.prepare(`UPDATE orbit_tasks SET lease_expires_at = ?, updated_at = ? WHERE id = ? AND lease_owner = ? AND status = ?`),
    staleRunning: db.prepare('SELECT * FROM orbit_tasks WHERE status = ? AND lease_expires_at IS NOT NULL AND lease_expires_at <= ?'),
    selectCancelled: db.prepare('SELECT status FROM orbit_tasks WHERE id = ?')
  };

  const patchStatement = (columns) => {
    const allowed = columns.filter((column) => TASK_COLUMNS.has(column));
    if (!allowed.length) throw new Error('No allowed columns to patch.');
    return db.prepare(`UPDATE orbit_tasks SET ${allowed.map((column) => `${column} = ?`).join(', ')}, updated_at = ? WHERE id = ?`);
  };
  statements.patchTask = patchStatement;

  const now = () => Date.now();

  const appendEvent = (taskId, type, message, data = null) => {
    const ts = now();
    const result = statements.insertEvent.run(taskId, ts, type, String(message || type), data == null ? null : JSON.stringify(data));
    return rowToEvent({ id: Number(result.lastInsertRowid), task_id: taskId, ts, type, message: String(message || type), data_json: data == null ? null : JSON.stringify(data) });
  };

  const patchTask = (id, patch) => {
    const normalized = {};
    for (const [key, value] of Object.entries(patch)) {
      normalized[COLUMN_ALIASES[key] || key] = value;
    }
    const columns = Object.keys(normalized).filter((column) => TASK_COLUMNS.has(column));
    if (!columns.length) return;
    const statement = patchStatement(columns);
    statement.run(...columns.map((column) => (column === 'plan_json' || column === 'sources_json' || column === 'files_json' || column === 'claims_json')
      ? (normalized[column] == null ? null : JSON.stringify(normalized[column]))
      : normalized[column]), now(), id);
  };

  const store = {
    dbPath,

    appendEvent,

    createTask({ ownerId = null, goal, plan = null, files = [], maxAttempts = DEFAULT_MAX_ATTEMPTS }) {
      const id = randomUUID();
      const ts = now();
      statements.insertTask.run(id, ownerId, goal, TASK_STATUS.PLANNED,
        plan == null ? null : JSON.stringify(plan), JSON.stringify(files), ts, ts, maxAttempts);
      appendEvent(id, EVENT_TYPES.CREATED, 'Research task created with a proposed plan.', { planSteps: plan?.steps?.length ?? 0 });
      return store.getTask(id);
    },

    getTask(id, ownerId = null) {
      return rowToTask(ownerId == null
        ? statements.selectTask.get(String(id))
        : statements.selectTaskForOwner.get(String(id), String(ownerId)));
    },

    listTasks(ownerId = null) {
      return (ownerId == null ? statements.listTasks.all() : statements.listTasksForOwner.all(String(ownerId))).map(rowToTask);
    },

    updateTask(id, patch) {
      patchTask(id, patch);
      return store.getTask(id);
    },

    // Atomic claim: queued -> running with lease + attempt increment.
    claimNext(owner, { leaseMs = LEASE_DURATION_MS, maxAttempts = DEFAULT_MAX_ATTEMPTS } = {}) {
      const ts = now();
      db.exec('BEGIN IMMEDIATE');
      try {
        const candidate = statements.claimCandidate.get(TASK_STATUS.QUEUED, ts);
        if (!candidate) {
          db.exec('COMMIT');
          return null;
        }
        const claim = db.prepare(`UPDATE orbit_tasks SET status = ?, lease_owner = ?, lease_expires_at = ?, attempt = attempt + 1,
          started_at = COALESCE(started_at, ?), updated_at = ? WHERE id = ? AND status = ?`)
          .run(TASK_STATUS.RUNNING, owner, ts + leaseMs, ts, ts, candidate.id, TASK_STATUS.QUEUED);
        if (claim.changes !== 1) {
          db.exec('ROLLBACK');
          return null;
        }
        const claimed = store.getTask(candidate.id);
        appendEvent(candidate.id, EVENT_TYPES.STARTED, `Worker ${owner} started the task (attempt ${claimed.attempt} of ${claimed.maxAttempts}).`);
        db.exec('COMMIT');
        return claimed;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },

    heartbeat(id, owner, { leaseMs = LEASE_DURATION_MS } = {}) {
      const ts = now();
      const result = statements.heartbeat.run(ts + leaseMs, ts, String(id), owner, TASK_STATUS.RUNNING);
      return result.changes === 1;
    },

    isCancelled(id) {
      const row = statements.selectCancelled.get(String(id));
      return !row || row.status === TASK_STATUS.CANCELLED;
    },

    completeTask(id, { reportMarkdown, sources = [], claims = [] }) {
      const ts = now();
      db.prepare(`UPDATE orbit_tasks SET status = ?, report_md = ?, sources_json = ?, claims_json = ?, error = NULL, finished_at = ?,
        lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ? AND status != ?`)
        .run(TASK_STATUS.COMPLETED, reportMarkdown, JSON.stringify(sources), JSON.stringify(claims), ts, ts, String(id), TASK_STATUS.CANCELLED);
      const task = store.getTask(id);
      if (task?.status === TASK_STATUS.COMPLETED) {
        appendEvent(id, EVENT_TYPES.COMPLETED, 'Research report saved.', { sources: sources.length });
      }
      return task;
    },

    failTask(id, error) {
      const ts = now();
      const message = String(error?.message || error || 'The research task failed.');
      db.prepare(`UPDATE orbit_tasks SET status = ?, error = ?, finished_at = ?, lease_owner = NULL,
        lease_expires_at = NULL, updated_at = ? WHERE id = ? AND status NOT IN (?, ?)`)
        .run(TASK_STATUS.FAILED, message, ts, ts, String(id), TASK_STATUS.COMPLETED, TASK_STATUS.CANCELLED);
      const task = store.getTask(id);
      if (task?.status === TASK_STATUS.FAILED) {
        appendEvent(id, EVENT_TYPES.FAILED, message);
      }
      return task;
    },

    cancelTask(id) {
      const task = store.getTask(id);
      if (!task) return { ok: false, error: 'Task not found.' };
      if (isTerminal(task.status)) return { ok: false, error: `Task is already ${task.status}.` };
      const ts = now();
      db.prepare(`UPDATE orbit_tasks SET status = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL,
        updated_at = ? WHERE id = ? AND status NOT IN (?, ?, ?)`)
        .run(TASK_STATUS.CANCELLED, ts, ts, String(id), TASK_STATUS.COMPLETED, TASK_STATUS.FAILED, TASK_STATUS.CANCELLED);
      const after = store.getTask(id);
      if (after.status === TASK_STATUS.CANCELLED) {
        appendEvent(id, EVENT_TYPES.CANCELLED, 'Task cancelled.');
        return { ok: true, task: after };
      }
      return { ok: false, error: `Task already finished as ${after.status}.` };
    },

    // Worker-crash recovery: running tasks with an expired lease are re-queued
    // (or failed honestly once attempts are exhausted). Completed is never
    // written by recovery — only a finished report can do that.
    recoverStale({ owner = null } = {}) {
      const ts = now();
      const stale = statements.staleRunning.all(TASK_STATUS.RUNNING, ts);
      const results = [];
      for (const row of stale) {
        const task = rowToTask(row);
        db.exec('BEGIN IMMEDIATE');
        try {
          const guarded = db.prepare(`UPDATE orbit_tasks SET lease_expires_at = ? WHERE id = ? AND status = ? AND lease_expires_at <= ?`)
            .run(ts + 5_000, task.id, TASK_STATUS.RUNNING, ts);
          if (guarded.changes !== 1) {
            db.exec('ROLLBACK');
            continue;
          }
          if (task.attempt >= task.maxAttempts) {
            const failTs = now();
            db.prepare(`UPDATE orbit_tasks SET status = ?, error = ?, finished_at = ?, lease_owner = NULL, lease_expires_at = NULL, updated_at = ? WHERE id = ?`)
              .run(TASK_STATUS.FAILED, `Worker crashed ${task.attempt} times without finishing. The task was not completed.`, failTs, failTs, task.id);
            appendEvent(task.id, EVENT_TYPES.FAILED, `Recovery gave up after ${task.attempt} attempts. The task was not completed — no report was saved.`);
          } else {
            const note = `Worker ${task.leaseOwner || 'unknown'} stopped responding; task re-queued (attempt ${task.attempt} of ${task.maxAttempts}).`;
            db.prepare(`UPDATE orbit_tasks SET status = ?, lease_owner = NULL, lease_expires_at = NULL, recovery_note = ?, updated_at = ? WHERE id = ?`)
              .run(TASK_STATUS.QUEUED, note, now(), task.id);
            appendEvent(task.id, EVENT_TYPES.RECOVERED, note, { previousAttempt: task.attempt });
          }
          db.exec('COMMIT');
          results.push({ id: task.id, recovered: true });
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      }
      return results;
    },

    getEvents(taskId, after = 0) {
      const afterId = Number(after);
      return statements.selectEvents.all(String(taskId), Number.isFinite(afterId) && afterId > 0 ? afterId : 0).map(rowToEvent);
    },

    close() {
      db.close();
    }
  };

  return store;
};
