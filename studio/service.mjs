// Creator Studio — generation service.
// Owns the async job lifecycle: submit → queued → processing → completed |
// failed | cancelled. Design rules that the tests pin down:
//
//   * A job is only COMPLETED after its output bytes are WRITTEN to disk —
//     there is no path that reports success for output that does not exist.
//   * Providers are resolved at submit time (a missing credential is a 409
//     with the exact env vars needed) AND again at run time (defense in
//     depth); either failure is an honest FAILED job, never a silent swap.
//   * Two-phase cancellation: queued jobs cancel instantly; running jobs are
//     aborted through their AbortController and settle as CANCELLED.
//   * Timeouts abort the provider call and fail the job with a timeout
//     message — provider errors are never retried into surprise duplicates.
//   * On boot, jobs left queued/processing by a dead process are failed with
//     an explicit restart message (recoverInterrupted) — never re-run.
//   * Duplicate submissions: an identical submission that is still queued or
//     processing returns the ORIGINAL job (flagged duplicate) instead of
//     creating a second one — a double-click can never spend quota twice.
//     Once the original settles the fingerprint is released, so legitimate
//     consecutive generations of the same prompt still work.

import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { JOB_STATUS, validateJobRequest } from './contract.mjs';
import { ProviderError } from './providers.mjs';

const redact = (text) => String(text || '')
  .replace(/\s+/g, ' ')
  .trim()
  .slice(0, 500)
  .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[redacted]');

// --- Duplicate-submission fingerprint (pure, unit-tested) -------------------
// A double-click, an accidental repeated form submit, or a network-level
// retry can POST the same creation twice — and every duplicate costs real
// provider quota (Cloudflare spends free Neurons per image). The fingerprint
// covers the owner, the resolved provider, the kind, the prompt and the
// canonical settings, so it can never collide across users or across
// different work. Settings are serialized with sorted keys so key order on
// the wire cannot defeat the match.
const canonical = (value) => {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  }
  const json = JSON.stringify(value);
  return json === undefined ? 'null' : json;
};

// JSON array framing keeps the hashed input unambiguous (no separator that
// could itself appear inside a prompt).
export const submissionFingerprint = ({ ownerId, kind, prompt, settings, providerId = null }) =>
  createHash('sha256')
    .update(JSON.stringify([
      String(ownerId ?? ''),
      String(kind ?? ''),
      String(providerId ?? ''),
      String(prompt ?? ''),
      canonical(settings ?? {})
    ]))
    .digest('hex');

export const createGenerationService = ({
  store,
  registry,
  outputDir,
  timeoutMs = 120_000,
  maxConcurrent = 2,
  schedule = setImmediate
}) => {
  mkdirSync(outputDir, { recursive: true });
  const recoveredCount = store.recoverInterrupted();

  const active = new Map(); // jobId → { abort }
  const waiting = [];
  // Submission fingerprint → jobId, for jobs still in flight. Server-side
  // duplicate protection: the frontend lock stops double-clicks, but a
  // retried request (network flake, replayed form post) can still arrive
  // here, and each duplicate would spend real provider quota. Entries are
  // released when the job settles, so legitimate consecutive generations of
  // the same prompt are never blocked.
  const submitted = new Map();

  const release = (jobId) => {
    for (const [fingerprint, id] of submitted) {
      if (id === jobId) submitted.delete(fingerprint);
    }
  };

  const drain = () => {
    while (active.size < maxConcurrent && waiting.length) start(waiting.shift());
  };

  const start = (jobId) => {
    const job = store.markProcessing(jobId);
    if (!job) { release(jobId); drain(); return; } // cancelled while queued — already terminal
    const controller = { abort: null };
    active.set(jobId, controller);
    void run(job, controller)
      .finally(() => { active.delete(jobId); release(jobId); drain(); });
  };

  const enqueue = (jobId) => {
    if (active.size >= maxConcurrent) waiting.push(jobId);
    else start(jobId);
  };

  const run = async (job, controller) => {
    const abort = new AbortController();
    controller.abort = () => abort.abort();
    let cancelled = store.isCancelRequested(job.id);
    let timedOut = false;
    const cancelPoll = setInterval(() => {
      if (store.isCancelRequested(job.id) && !cancelled) {
        cancelled = true;
        abort.abort();
      }
    }, 200);
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, timeoutMs);

    try {
      if (cancelled) throw new ProviderError('CANCELLED', 'Cancelled before generation started.');
      const resolved = registry.resolve(job.kind, job.provider);
      if (!resolved.ok) throw new ProviderError(resolved.error, resolved.message);
      const result = await resolved.provider.generate({
        prompt: job.prompt,
        settings: job.settings,
        signal: abort.signal
      });
      if (cancelled || store.isCancelRequested(job.id)) throw new ProviderError('CANCELLED', 'Cancelled.');
      if (!result?.bytes?.length) throw new ProviderError('PROVIDER_ERROR', 'The provider returned no output.');

      // Output is persisted BEFORE the job is marked completed, so a completed
      // job always has a real file behind it.
      const filename = `${job.id}.${result.ext}`;
      writeFileSync(path.join(outputDir, filename), result.bytes);
      const outputs = [{
        index: 0,
        filename,
        mime: result.mime,
        bytes: result.bytes.length,
        meta: result.meta || {}
      }];
      const finished = store.completeJob(job.id, outputs);
      if (!finished.ok) {
        // Cancelled in the final instant: the file exists but the job is
        // honestly not "completed" — remove it so history never shows an
        // output for a cancelled job.
        try { rmSync(path.join(outputDir, filename), { force: true }); } catch { /* best effort */ }
      }
    } catch (error) {
      // Re-read the store: cancel() may have aborted the call externally,
      // before the poll interval ever set the local flag.
      const cancelRequested = cancelled || store.isCancelRequested(job.id);
      if (cancelRequested && !timedOut) {
        store.cancelJob(job.id);
      } else if (timedOut) {
        store.failJob(job.id, `Generation timed out after ${Math.round(timeoutMs / 1000)} seconds.`);
      } else if (error?.name === 'AbortError') {
        // Aborted for a reason we do not recognize: report it as a failure
        // with the abort reason rather than inventing a status.
        store.failJob(job.id, 'The generation was aborted before it finished.');
      } else if (error?.code === 'PROVIDER_NOT_CONFIGURED') {
        store.failJob(job.id, redact(error.message));
      } else {
        store.failJob(job.id, redact(error?.message) || 'The generation failed.');
      }
    } finally {
      clearTimeout(timer);
      clearInterval(cancelPoll);
    }
  };

  const submit = ({ ownerId, kind, prompt, settings, providerId = null } = {}) => {
    const valid = validateJobRequest({ kind, prompt, settings });
    if (!valid.ok) return { ok: false, status: 400, error: valid.error };
    const resolved = registry.resolve(valid.kind, providerId);
    if (!resolved.ok) {
      return { ok: false, status: 409, error: resolved.error, requires: resolved.requires, message: resolved.message };
    }
    // Duplicate guard: an identical submission from the same owner for the
    // same provider while the original is still queued/processing returns
    // the original job instead of creating (and paying for) a second one.
    // Fingerprinting uses the RESOLVED provider id, so a client-supplied
    // providerId alias cannot defeat or cross the match. Terminal jobs are
    // released, so a re-run after completion always creates a new job.
    const fingerprint = submissionFingerprint({
      ownerId,
      kind: valid.kind,
      prompt: valid.prompt,
      settings: valid.settings,
      providerId: resolved.provider.id
    });
    const inFlightId = submitted.get(fingerprint);
    if (inFlightId) {
      const existing = store.getJob(inFlightId, ownerId);
      if (existing && (existing.status === JOB_STATUS.QUEUED || existing.status === JOB_STATUS.PROCESSING)) {
        return { ok: true, job: existing, duplicate: true };
      }
      submitted.delete(fingerprint); // stale entry (terminal or foreign) — fall through
    }
    const job = store.createJob({
      ownerId,
      kind: valid.kind,
      prompt: valid.prompt,
      settings: valid.settings,
      provider: resolved.provider.id
    });
    submitted.set(fingerprint, job.id);
    schedule(() => enqueue(job.id));
    return { ok: true, job: store.getJob(job.id, ownerId) };
  };

  const cancel = (jobId) => {
    const result = store.requestCancel(jobId);
    if (!result.ok) return result;
    if (result.phase === 'requested') active.get(jobId)?.abort?.();
    return { ok: true, job: store.getJob(jobId, result.job.ownerId) };
  };

  return {
    submit,
    cancel,
    outputDir,
    recoveredCount,
    timeoutMs,
    activeCount: () => active.size
  };
};
