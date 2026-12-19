// Orbit Agents — local worker (separate Node.js process).
// Runs independently of the browser and of the Express request cycle: the
// server spawns it once at boot (or you can run `node orbit/worker.mjs`
// yourself). It polls the SQLite task store, claims queued tasks with a lease,
// executes them, and recovers tasks abandoned by a crashed worker.
//
// Execution contract (see taskContract.mjs): claim -> execute -> complete/fail.
// A future remote worker would implement the same contract over an API.

import 'dotenv/config';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createTavilySearchProvider } from '../server/tavily.mjs';
import { runResearch } from '../server/research.mjs';
import { createTaskStore } from './store.mjs';
import { CancellationError, executeTask } from './executor.mjs';
import { fetchPage } from './retrieve.mjs';
import { createOrbitModel, orbitHealthCheck, orbitStreamGenerate, ORBIT_KEY_ENV, ORBIT_MODEL_ID, ORBIT_PROVIDER_LABEL } from './model.mjs';
import { DEFAULT_MAX_ATTEMPTS, FETCH_TIMEOUT_MS, MAX_FETCH_PAGES } from './taskContract.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const createWorker = ({ store, search, generate, healthCheck, fetchPage: fetchPageImpl, owner = `local-worker-${process.pid}`, retryDelayMs, retryAttempts, maxFetchPages, fetchTimeoutMs } = {}) => {
  let running = false;

  const runOnce = async () => {
    store.recoverStale({ owner });
    const task = store.claimNext(owner, { maxAttempts: DEFAULT_MAX_ATTEMPTS });
    if (!task) return null;
    try {
      await executeTask({ task, store, owner, search, generate, healthCheck, fetchPage: fetchPageImpl, retryDelayMs, retryAttempts, maxFetchPages, fetchTimeoutMs });
    } catch (error) {
      if (error instanceof CancellationError || error?.name === 'CancellationError') {
        store.cancelTask(task.id);
      } else {
        store.failTask(task.id, error);
      }
    }
    return task;
  };

  return {
    owner,
    runOnce,

    start({ pollMs = 1500 } = {}) {
      running = true;
      const loop = async () => {
        while (running) {
          let worked = null;
          try {
            worked = await runOnce();
          } catch (error) {
            console.error('[orbit worker] task processing error:', error?.message || error);
          }
          if (!worked) await new Promise((resolve) => setTimeout(resolve, pollMs));
        }
      };
      loop();
      return { stop: () => { running = false; } };
    }
  };
};

const main = async () => {
  const dbPath = process.env.ORBIT_DB || path.join(projectRoot, 'data', 'orbit.db');
  const pollMs = Number(process.env.ORBIT_POLL_MS) || 1500;
  const store = createTaskStore({ dbPath });

  // Orbit runs on ONE exact model, pinned in ./model.mjs. Groq is built by
  // the existing server/groq.mjs client with the same GROQ_API_KEY the
  // chat integration reads; there is no local fallback here, so a missing key
  // or a failing model surfaces as an honest task failure instead of silently
  // running the report on a different model.
  //
  // Timing: ORBIT_AI_TIMEOUT_MS keeps its meaning — the absolute ceiling for
  // one whole report generation (queue + prefill + writing), passed straight
  // to the Groq client as its request deadline. ORBIT_NUM_CTX /
  // ORBIT_NUM_PREDICT / ORBIT_AI_STARTUP_TIMEOUT_MS / ORBIT_AI_IDLE_TIMEOUT_MS
  // were local-runtime tuning knobs and no longer apply to a cloud call.
  const orbitModel = createOrbitModel();
  if (!orbitModel) {
    console.error(`[orbit worker] ${ORBIT_KEY_ENV} is not configured — queued tasks will fail honestly with AI_PROVIDER_NOT_CONFIGURED. Orbit will not fall back to another model.`);
  }
  const searchProvider = createTavilySearchProvider();

  // Bounded page retrieval (Phase 1.2). ORBIT_FETCH=0 disables it — sources
  // then keep their search excerpts and say so honestly.
  const fetchEnabled = process.env.ORBIT_FETCH !== '0';
  const fetchTimeoutMs = Number(process.env.ORBIT_FETCH_TIMEOUT_MS) || FETCH_TIMEOUT_MS;
  const maxFetchPages = Number(process.env.ORBIT_FETCH_MAX_PAGES) || MAX_FETCH_PAGES;

  const worker = createWorker({
    store,
    owner: `local-worker-${process.pid}`,
    healthCheck: orbitHealthCheck(orbitModel),
    // Orbit report generation streams: response headers arrive immediately, so
    // a multi-minute generation never trips a header timeout. The adapter
    // drains the generator to completion (which is what makes finalPayload
    // available) and FORWARDS each piece to the executor's onChunk callback as
    // it arrives, so the draft reaches the event store while the model is
    // still writing. Stream errors, timeouts, and empty output reject here and
    // the task then fails honestly — a failed stream can never be saved as a
    // completed report.
    generate: orbitStreamGenerate(orbitModel),
    search: async (query, { signal } = {}) => runResearch({ prompt: query, explicit: true, provider: searchProvider, signal }),
    fetchPage: fetchEnabled ? (url, options) => fetchPage(url, { timeoutMs: fetchTimeoutMs, ...options }) : undefined,
    maxFetchPages,
    fetchTimeoutMs
  });

  console.info(`[orbit worker] started (pid ${process.pid}, db ${dbPath}, model ${ORBIT_MODEL_ID} via ${ORBIT_PROVIDER_LABEL})`);
  const loop = worker.start({ pollMs });
  const shutdown = () => {
    console.info('[orbit worker] shutting down.');
    loop.stop();
    setTimeout(() => {
      store.close();
      process.exit(0);
    }, 250);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
};

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((error) => {
    console.error('[orbit worker] fatal:', error);
    process.exit(1);
  });
}
