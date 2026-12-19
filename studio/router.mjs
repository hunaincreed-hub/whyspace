// Creator Studio — Express router.
// Mounted by server.mjs at /api/studio. Dependencies are injected so tests
// can mount the same router with a temp database, a fake provider registry,
// and a temp output directory. Routes never generate — they submit jobs to
// the service, read job state, and stream completed output files.

import express from 'express';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { JOB_KIND_LIST } from './contract.mjs';

const JOB_ID_PATTERN = /^[a-f0-9-]{36}$/i;
const wrap = (handler) => (request, response, next) => Promise.resolve(handler(request, response, next)).catch(next);

const toApiJob = (job) => job && ({
  id: job.id,
  kind: job.kind,
  prompt: job.prompt,
  settings: job.settings,
  provider: job.provider,
  status: job.status,
  outputs: (job.outputs || []).map(({ index, filename: _filename, mime, bytes, meta }) => ({
    index, downloadUrl: `/api/studio/jobs/${job.id}/outputs/${index}`, mime, bytes, meta
  })),
  error: job.error,
  createdAt: job.createdAt,
  updatedAt: job.updatedAt,
  startedAt: job.startedAt,
  finishedAt: job.finishedAt
});

export const createStudioRouter = ({
  store,
  service,
  registry,
  ensureOwner,
  limit = null
}) => {
  const router = express.Router();
  const owner = (request, response) => ensureOwner(request, response);

  if (limit) {
    router.use((request, response, next) => {
      const allowance = limit(request.ip || request.socket.remoteAddress || 'unknown');
      if (!allowance.allowed) {
        return response.status(429).json({
          error: 'Too many generation requests. Try again shortly.',
          retryAfterSeconds: allowance.retryAfterSeconds
        });
      }
      return next();
    });
  }

  const loadJob = (request, response) => {
    const id = String(request.params.id || '');
    if (!JOB_ID_PATTERN.test(id)) {
      response.status(400).json({ error: 'Invalid job identifier.' });
      return null;
    }
    const job = store.getJob(id, owner(request, response));
    if (!job) {
      response.status(404).json({ error: 'Job not found.' });
      return null;
    }
    return job;
  };

  // Provider discovery: booleans and env-var NAMES only, never key values.
  router.get('/providers', wrap(async (request, response) => {
    response.json({ kinds: registry.listProviderStatus() });
  }));

  router.post('/jobs', wrap(async (request, response) => {
    const result = service.submit({
      ownerId: owner(request, response),
      kind: request.body?.kind,
      prompt: request.body?.prompt,
      settings: request.body?.settings,
      providerId: request.body?.providerId ?? null
    });
    if (!result.ok) {
      return response.status(result.status).json({
        error: result.error,
        ...(result.requires ? { requires: result.requires } : {}),
        ...(result.message ? { message: result.message } : {})
      });
    }
    return response.status(201).json({ job: toApiJob(store.getJob(result.job.id, result.job.ownerId)) });
  }));

  router.get('/jobs', wrap(async (request, response) => {
    const kind = request.query.kind ? String(request.query.kind) : null;
    if (kind && !JOB_KIND_LIST.includes(kind)) {
      return response.status(400).json({ error: `Unknown creation kind "${kind}".` });
    }
    const jobs = store.listJobs(owner(request, response), { kind });
    return response.json({ jobs: jobs.map(toApiJob) });
  }));

  router.get('/jobs/:id', wrap(async (request, response) => {
    const job = loadJob(request, response);
    if (!job) return undefined;
    return response.json({ job: toApiJob(job) });
  }));

  router.post('/jobs/:id/cancel', wrap(async (request, response) => {
    const job = loadJob(request, response);
    if (!job) return undefined;
    const result = service.cancel(job.id);
    if (!result.ok) return response.status(409).json({ error: result.error });
    return response.json({ job: toApiJob(store.getJob(job.id, job.ownerId)) });
  }));

  // Completed output files. The filename is always derived from the job's own
  // id by the service, and re-checked here — a crafted id/index can never
  // read a file outside the output directory.
  router.get('/jobs/:id/outputs/:index', wrap(async (request, response) => {
    const job = loadJob(request, response);
    if (!job) return undefined;
    const index = Number(request.params.index);
    const output = (job.outputs || []).find((entry) => entry.index === index);
    if (!output || job.status !== 'completed') {
      return response.status(404).json({ error: 'Output not found.' });
    }
    if (!output.filename.startsWith(`${job.id}.`)) {
      return response.status(404).json({ error: 'Output not found.' });
    }
    const filePath = path.join(service.outputDir, output.filename);
    if (!existsSync(filePath) || !statSync(filePath).isFile()) {
      return response.status(404).json({ error: 'Output file is missing.' });
    }
    const data = readFileSync(filePath);
    if (!data.length) return response.status(404).json({ error: 'Output file is empty.' });
    response.setHeader('Content-Type', output.mime);
    response.setHeader('Content-Length', String(data.length));
    response.setHeader('Cache-Control', 'private, max-age=3600');
    const disposition = output.mime.startsWith('image/') ? 'inline' : 'attachment';
    response.setHeader('Content-Disposition', `${disposition}; filename="${output.filename}"`);
    return response.send(data);
  }));

  return router;
};
