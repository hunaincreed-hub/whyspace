// Creator Studio — SQLite job store.
// Mirrors orbit/store.mjs (node:sqlite, WAL, owner-scoped rows) but stays
// deliberately smaller: generation jobs have no plan, no worker lease, and no
// event stream — status + outputs + error is the whole lifecycle. The same
// database file is opened by the Express process only, so one process owns
// every write.

import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { JOB_STATUS, isTerminal } from './contract.mjs';

const JOB_COLUMNS = new Set([
  'status', 'provider', 'settings_json', 'outputs_json', 'error',
  'cancel_requested', 'started_at', 'finished_at'
]);

const rowToJob = (row) => row && ({
  id: row.id,
  ownerId: row.owner_id,
  kind: row.kind,
  prompt: row.prompt,
  settings: row.settings_json ? JSON.parse(row.settings_json) : {},
  provider: row.provider,
  status: row.status,
  outputs: row.outputs_json ? JSON.parse(row.outputs_json) : [],
  error: row.error,
  cancelRequested: Boolean(row.cancel_requested),
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  startedAt: row.started_at ?? null,
  finishedAt: row.finished_at ?? null
});

export const createJobStore = ({ dbPath, now = Date.now }) => {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec('PRAGMA busy_timeout=5000;');
  db.exec(`
    CREATE TABLE IF NOT EXISTS studio_jobs (
      id TEXT PRIMARY KEY,
      owner_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      prompt TEXT NOT NULL,
      settings_json TEXT,
      provider TEXT,
      status TEXT NOT NULL,
      outputs_json TEXT,
      error TEXT,
      cancel_requested INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_studio_jobs_owner ON studio_jobs(owner_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_studio_jobs_status ON studio_jobs(status, created_at ASC);
  `);

  const statements = {
    insert: db.prepare(`INSERT INTO studio_jobs (id, owner_id, kind, prompt, settings_json, provider, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)`),
    selectForOwner: db.prepare('SELECT * FROM studio_jobs WHERE id = ? AND owner_id = ?'),
    listForOwner: db.prepare('SELECT * FROM studio_jobs WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?'),
    listByKindForOwner: db.prepare('SELECT * FROM studio_jobs WHERE owner_id = ? AND kind = ? ORDER BY created_at DESC LIMIT ?'),
    update: null, // dynamic columns, built below
    recover: db.prepare(`UPDATE studio_jobs SET status = ?, error = ?, cancel_requested = 0, finished_at = ?, updated_at = ?
      WHERE status IN (?, ?)`),
    activeCount: db.prepare("SELECT COUNT(*) AS n FROM studio_jobs WHERE status IN ('queued', 'processing')")
  };

  const patchStatement = (columns) => {
    const allowed = columns.filter((column) => JOB_COLUMNS.has(column));
    if (!allowed.length) throw new Error('No allowed columns to patch.');
    return db.prepare(`UPDATE studio_jobs SET ${allowed.map((column) => `${column} = ?`).join(', ')}, updated_at = ? WHERE id = ?`);
  };
  statements.update = patchStatement;

  const patch = (id, values) => {
    const columns = Object.keys(values);
    const statement = patchStatement(columns);
    statement.run(...columns.map((column) => values[column]), now(), id);
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    return rowToJob(row);
  };

  const createJob = ({ ownerId, kind, prompt, settings = {}, provider = null }) => {
    const id = randomUUID();
    const timestamp = now();
    statements.insert.run(id, ownerId, kind, prompt, JSON.stringify(settings || {}), JOB_STATUS.QUEUED, timestamp, timestamp);
    return getJob(id, ownerId);
  };

  const getJob = (id, ownerId) => rowToJob(statements.selectForOwner.get(id, ownerId));

  const listJobs = (ownerId, { kind = null, limit = 50 } = {}) => {
    const bounded = Math.max(1, Math.min(Number(limit) || 50, 200));
    const rows = kind
      ? statements.listByKindForOwner.all(ownerId, kind, bounded)
      : statements.listForOwner.all(ownerId, bounded);
    return rows.map(rowToJob);
  };

  // queued → processing. Returns the job, or null when the job was already
  // claimed / cancelled / terminal — the caller must never run a job twice.
  const markProcessing = (id) => {
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    if (!row || row.status !== JOB_STATUS.QUEUED || row.cancel_requested) return null;
    return patch(id, { status: JOB_STATUS.PROCESSING, started_at: now(), error: null });
  };

  const completeJob = (id, outputs) => {
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    if (!row || isTerminal(row.status)) return { ok: false, error: 'This job has already finished.' };
    if (row.cancel_requested) return { ok: false, error: 'This job was cancelled.' };
    const job = patch(id, {
      status: JOB_STATUS.COMPLETED,
      outputs_json: JSON.stringify(outputs || []),
      finished_at: now(),
      error: null
    });
    return { ok: true, job };
  };

  const failJob = (id, error) => {
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    if (!row || isTerminal(row.status)) return { ok: false, error: 'This job has already finished.' };
    const job = patch(id, {
      status: JOB_STATUS.FAILED,
      error: String(error || 'The generation failed.'),
      finished_at: now()
    });
    return { ok: true, job };
  };

  // Cancel is two-phase: a QUEUED job can be cancelled outright; a PROCESSING
  // job gets cancel_requested, which the running service observes and turns
  // into CANCELLED (the provider call is aborted at the same time).
  const requestCancel = (id) => {
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    if (!row) return { ok: false, error: 'Job not found.' };
    if (isTerminal(row.status)) return { ok: false, error: 'This job has already finished.' };
    if (row.status === JOB_STATUS.QUEUED) {
      const job = patch(id, {
        status: JOB_STATUS.CANCELLED,
        cancel_requested: 0,
        error: null,
        finished_at: now()
      });
      return { ok: true, job, phase: 'cancelled' };
    }
    patch(id, { cancel_requested: 1 });
    return { ok: true, job: getJob(id, row.owner_id), phase: 'requested' };
  };

  const cancelJob = (id) => {
    const row = db.prepare('SELECT * FROM studio_jobs WHERE id = ?').get(id);
    if (!row || isTerminal(row.status)) return { ok: false, error: 'This job has already finished.' };
    const job = patch(id, { status: JOB_STATUS.CANCELLED, cancel_requested: 0, finished_at: now() });
    return { ok: true, job };
  };

  const isCancelRequested = (id) => {
    const row = db.prepare('SELECT cancel_requested FROM studio_jobs WHERE id = ?').get(id);
    return Boolean(row && row.cancel_requested);
  };

  // Server restart recovery: anything still queued/processing belonged to a
  // process that is gone. Fail those jobs honestly instead of leaving them
  // stranded as "processing" forever — a job is never silently re-run.
  const recoverInterrupted = () => {
    const timestamp = now();
    const result = statements.recover.run(
      JOB_STATUS.FAILED,
      'The server restarted before this job finished.',
      timestamp, timestamp,
      JOB_STATUS.QUEUED, JOB_STATUS.PROCESSING
    );
    return result.changes;
  };

  const countJobs = () => Number(statements.activeCount.get().n);

  const close = () => db.close();

  return {
    createJob, getJob, listJobs, markProcessing, completeJob, failJob,
    requestCancel, cancelJob, isCancelRequested, recoverInterrupted, countJobs, close
  };
};
