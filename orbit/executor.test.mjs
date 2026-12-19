// Orbit Agents — executor tests: evidence gathering, honest reporting,
// citation validation (no fabricated URLs), cancellation, and model failure.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskStore } from './store.mjs';
import { AIProviderError } from '../server/aiProvider.mjs';
import { CancellationError, buildEvidenceBlock, checkGoalRequirements, checkReportCompliance, executeTask, validateCitations } from './executor.mjs';
import { TASK_STATUS } from './taskContract.mjs';

const SOURCES = [
  { title: 'Heat pump efficiency explained', url: 'https://example.com/heat-pumps', publisher: 'Example', domain: 'example.com', publishedAt: null, snippet: 'Heat pumps move heat rather than generating it...' },
  { title: 'Cold climate field study', url: 'https://data.example.org/study', publisher: 'Example Data', domain: 'data.example.org', publishedAt: '2025-11-02', snippet: 'Field measurements below -20C showed...' }
];

const plan = { queries: ['heat pumps cold climate'], steps: ['Search', 'Evaluate', 'Write report'], source: 'model', notes: null };

const setup = () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-exec-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  const startTask = (goal = 'How do heat pumps perform in cold climates?') => {
    const task = store.createTask({ goal, plan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    return store.claimNext('test-worker');
  };
  const deps = {
    owner: 'test-worker',
    store,
    search: async () => ({ status: 'SEARCH_SUCCESS', sources: SOURCES }),
    generate: async () => ({ text: '## Summary\nHeat pumps move heat [1]. Cold-climate data exists [2].\n\n## Findings\nField measurements below -20C support cold-climate use [2].\n\n## Sources\n[1] https://example.com/heat-pumps\n[2] https://data.example.org/study' }),
    healthCheck: async () => ({ status: 'ONLINE' }),
    retryDelayMs: 1
  };
  return { dir, store, startTask, deps };
};

test('citation validation strips URLs that are not in the evidence set', () => {
  const report = 'Claims [1] and a fake one (https://fake.example/never-seen). Also https://example.com/heat-pumps stays.';
  const { report: cleaned, removed } = validateCitations(report, SOURCES);
  assert.ok(cleaned.includes('https://example.com/heat-pumps'));
  assert.ok(cleaned.includes('[citation removed: unrecognized URL]'));
  assert.ok(!cleaned.includes('https://fake.example/never-seen'));
  assert.deepEqual(removed, ['https://fake.example/never-seen']);
});

test('happy path: progress events, saved report, evidence-only URLs', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const result = await executeTask({ task, ...deps });
    assert.equal(result.sourceCount, 2);
    assert.deepEqual(result.removedUrls, []);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.equal(done.sources.length, 2);
    assert.match(done.reportMarkdown, /https:\/\/example\.com\/heat-pumps/);
    const types = store.getEvents(task.id, 0).map((event) => event.type);
    for (const expected of ['created', 'started', 'planning', 'searching', 'searched', 'reviewing', 'writing', 'validating', 'completed']) {
      assert.ok(types.includes(expected), `missing event ${expected}`);
    }
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('fabricated citations are removed and the editor note is appended', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const lyingModel = { ...deps, generate: async () => ({ text: '## Summary\nSee https://fake.example/invented for details [1].\n\n## Findings\nThe pricing page states a limit of 100 requests per day [1].\n\n## Sources\n[1] https://example.com/heat-pumps' }) };
    await executeTask({ task, ...lyingModel });
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    const bodyOnly = done.reportMarkdown.split(/\n---\n_Editor note/)[0];
    assert.ok(!bodyOnly.includes('https://fake.example/invented'), 'fabricated URL must not survive in the report body');
    assert.match(done.reportMarkdown, /Editor note.*1 URL\(s\) not present in the evidence \(https:\/\/fake\.example\/invented\)/);
    // The invented source must not survive anywhere: not in the body, not in
    // the canonical source list (the editor note legitimately echoes it).
    const sourceSection = (done.reportMarkdown.split('## Sources')[1] || '').split('\n---')[0];
    assert.ok(!sourceSection.includes('fake.example'), 'canonical list must contain only evidence URLs');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('zero gathered sources produce an honest partial gap report, never a guess', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const result = await executeTask({ task, ...deps, search: async () => ({ status: 'SEARCH_BLOCKED', sources: [] }) });
    assert.equal(result.partial, true);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'a partial report is still a completed research run');
    assert.equal(done.sources.length, 0);
    assert.match(done.reportMarkdown, /PARTIAL REPORT/);
    assert.match(done.reportMarkdown, /remains unverified/);
    assert.match(done.reportMarkdown, /Query "heat pumps cold climate": search blocked/i);
    assert.match(done.reportMarkdown, /No sources were retrieved/);
    // No fabricated claims can hide in a report that states nothing factual.
    assert.ok(!/https?:\/\//.test(done.reportMarkdown), 'partial report must contain no URLs at all');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a task cancelled before execution starts is not run', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    store.cancelTask(task.id);
    await assert.rejects(executeTask({ task, ...deps }), CancellationError);
    assert.equal(store.getTask(task.id).status, TASK_STATUS.CANCELLED);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancellation during search stops the run before writing a report', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const cancellingSearch = async () => {
      store.cancelTask(task.id);
      return { status: 'SEARCH_SUCCESS', sources: SOURCES };
    };
    await assert.rejects(executeTask({ task, ...deps, search: cancellingSearch }), CancellationError);
    assert.equal(store.getTask(task.id).status, TASK_STATUS.CANCELLED);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an offline model fails the task honestly after retries', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    await assert.rejects(
      executeTask({ task, ...deps, healthCheck: async () => ({ status: 'OFFLINE', code: 'GEMINI_UNAVAILABLE' }), retryAttempts: 3 }),
      /offline after several checks \(GEMINI_UNAVAILABLE\)/,
      'the real provider code reaches the user instead of a generic "offline"'
    );
    const events = store.getEvents(task.id, 0);
    assert.ok(events.filter((event) => event.type === 'reviewing').length >= 2, 'retry attempts must be reported as progress');
    assert.equal(store.getTask(task.id).reportMarkdown, null, 'no report is written when the model is not there');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an unconfigured model fails honestly and never blames a model Orbit does not use', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    await assert.rejects(
      executeTask({ task, ...deps, healthCheck: async () => ({ status: 'OFFLINE', code: 'AI_PROVIDER_NOT_CONFIGURED' }), retryAttempts: 2 }),
      /offline after several checks \(AI_PROVIDER_NOT_CONFIGURED\)/
    );
    assert.equal(store.getTask(task.id).reportMarkdown, null, 'no report is written when the model is not there');
    const events = store.getEvents(task.id, 0);
    assert.ok(events.some((event) => String(event.message || '').includes('AI_PROVIDER_NOT_CONFIGURED')), 'the code is visible in the task progress');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a long model call keeps the lease alive so no false recovery strikes mid-run', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    // Claim with a 150ms lease: a healthy multi-minute generate would blow
    // straight past it without the interval heartbeat.
    const fresh = store.createTask({
      goal: 'Lease heartbeat during long generation',
      plan: { queries: ['heat pumps cold climate'], steps: ['Search', 'Write report'], source: 'fallback', notes: null }
    });
    store.updateTask(fresh.id, { status: TASK_STATUS.QUEUED });
    const shortLeaseTask = store.claimNext('test-worker', { leaseMs: 150 });
    assert.equal(shortLeaseTask.id, fresh.id);
    let staleDuringRun = null;
    const result = await executeTask({
      task: shortLeaseTask,
      ...deps,
      heartbeatIntervalMs: 40,
      generate: async () => {
        await new Promise((resolve) => setTimeout(resolve, 350));
        // Simulate a second worker sweeping for crashes while generation runs.
        staleDuringRun = store.recoverStale({ owner: 'other-worker' });
        return { text: '## Summary\nHeat pumps move heat [1].\n\n## Findings\nCold-climate efficiency data exists [1].' };
      }
    });
    assert.deepEqual(staleDuringRun, [], 'the lease must still be valid while the model is running');
    assert.equal(store.getTask(fresh.id).status, TASK_STATUS.COMPLETED);
    assert.equal(store.getTask(fresh.id).attempt, 1, 'no re-queue happened');
    assert.ok(result.sourceCount >= 1);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Page retrieval integration (Phase 1.2) ----------------------------------

test('a timed-out page falls back to its search snippet and the report says so', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const result = await executeTask({
      task, ...deps,
      fetchPage: async () => ({ ok: false, reason: 'timeout', error: 'Page exceeded the 8000 ms retrieval deadline.' })
    });
    assert.equal(result.fetchedPages, 0);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'a failed retrieval never fails the task — the snippet is the fallback');
    for (const source of done.sources) {
      assert.equal(source.retrieval, 'snippet');
      assert.equal(source.fetch.status, 'timeout');
    }
    assert.ok(done.reportMarkdown.includes('page retrieval failed (timed out); search snippet retained'));
    assert.ok(!/full page retrieved/.test(done.reportMarkdown), 'the report never pretends a page was read');
    const fetchedEvent = store.getEvents(task.id, 0).find((event) => event.type === 'fetched');
    assert.equal(fetchedEvent.data.fetched, 0);
    assert.equal(fetchedEvent.data.failures.length, 2, 'every failure is reported honestly');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a private/blocked page is reported with its block reason, snippet retained', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    await executeTask({
      task, ...deps,
      fetchPage: async () => ({ ok: false, reason: 'blocked_private', error: 'Private address 10.0.0.5 is not allowed.' })
    });
    const done = store.getTask(task.id);
    assert.ok(done.reportMarkdown.includes('page retrieval failed (blocked (private or local address)); search snippet retained'));
    assert.equal(done.sources[0].fetch.status, 'blocked_private');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a successfully fetched page flows into the evidence and the source list', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const result = await executeTask({
      task, ...deps,
      fetchPage: async (url) => ({
        ok: true,
        title: 'Heat pump study',
        text: 'Heat pumps move heat rather than generating it. Cold-climate field data shows strong performance below -20C with defrost cycles.',
        httpStatus: 200,
        bytes: 512,
        durationMs: 15,
        finalUrl: url
      })
    });
    assert.equal(result.fetchedPages, 2);
    const done = store.getTask(task.id);
    for (const source of done.sources) {
      assert.equal(source.retrieval, 'fetched');
      assert.equal(source.pageTitle, 'Heat pump study');
      assert.ok(source.pageText.includes('defrost cycles'));
      assert.equal(source.fetch.status, 'ok');
    }
    assert.match(done.reportMarkdown, /full page retrieved \(\d+ characters of article text\)/);
    const events = store.getEvents(task.id, 0).map((event) => event.type);
    assert.ok(events.includes('fetching') && events.includes('fetched'), 'retrieval is visible as progress');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Streamed report generation must fail honestly, never falsely complete --

test('an empty model report fails the task honestly and saves no report', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    await assert.rejects(
      executeTask({ task, ...deps, generate: async () => ({ text: '   ' }) }),
      /empty report/i
    );
    const done = store.getTask(task.id);
    // executeTask throws; the worker (see worker.test.mjs) maps this to FAILED.
    assert.notEqual(done.status, TASK_STATUS.COMPLETED, 'an empty generation can never complete the task');
    assert.equal(done.reportMarkdown, null, 'no report may be saved when generation produced nothing');
    assert.deepEqual(done.claims, [], 'no claims are recorded');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a persistently non-compliant model yields an honest format-failure partial, never an uncited answer', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const result = await executeTask({
      task, ...deps,
      generate: async () => ({ text: 'Happy to help! Ask me anything about heat pumps.' })
    });
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.equal(result.partial, true);
    assert.equal(result.formatFailures, 2, 'draft 1 and the bounded rewrite were both rejected');
    assert.match(done.reportMarkdown, /PARTIAL REPORT/);
    assert.match(done.reportMarkdown, /no "## Answer" section/);
    assert.ok(!/Ask me anything/.test(done.reportMarkdown), 'the chat-style text must not survive into the saved report');
    const bodyOnly = done.reportMarkdown.split('## Sources')[0];
    assert.ok(!/https?:\/\//.test(bodyOnly), 'no URLs are claimed as evidence by a format-failure report body');
    assert.deepEqual(result.claims, {}, 'no factual claims are saved');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Quality gate: per-section citation coverage (Phase 1.2) -----------------

test('a citation only in Evidence gaps does not satisfy Answer/Findings coverage', () => {
  const body = '## Answer\nHeat pumps move heat rather than generating it.\n\n## Findings\nField measurements support cold-climate use.\n\n## Evidence gaps\n- One retrieved item remains open [1].';
  const { ok, reasons } = checkReportCompliance(body, 2);
  assert.equal(ok, false, 'gaps-only citations cannot vouch for the answer');
  assert.ok(reasons.some((reason) => reason.includes('no citation inside "## Answer"')), `missing Answer rule: ${reasons.join('; ')}`);
  assert.ok(reasons.some((reason) => reason.includes('no citation inside "## Findings"')), `missing Findings rule: ${reasons.join('; ')}`);
  assert.ok(!reasons.includes('no citations to the retrieved sources'), 'a valid citation exists — the failure is per-section coverage');

  // Same body with citations inside both required sections passes.
  const covered = checkReportCompliance('## Answer\nHeat pumps move heat [1].\n\n## Findings\nField measurements support the claim [2].\n\n## Evidence gaps\n- Open item [1].', 2);
  assert.equal(covered.ok, true, covered.reasons.join('; '));
});

test('a draft whose only citation is an invalid ID has no citation coverage', () => {
  const { ok, reasons } = checkReportCompliance('## Answer\nA claim [99].\n\n## Findings\nAnother claim [7].', 2);
  assert.equal(ok, false);
  assert.ok(reasons.includes('no citations to the retrieved sources'), 'out-of-range IDs are not citations');
});

test('a draft whose only citation sits in Evidence gaps is rejected end-to-end and yields an honest partial', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const gapsOnly = { ...deps, generate: async () => ({ text: '## Summary\nHeat pumps move heat rather than generating it.\n\n## Findings\nField measurements support cold-climate use.\n\n## Evidence gaps\n- One retrieved source was never cited [1].' }) };
    const result = await executeTask({ task, ...gapsOnly });
    assert.equal(result.partial, true, 'both drafts fail the coverage rule');
    assert.equal(result.formatFailures, 2);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'the partial is still a completed run');
    assert.match(done.reportMarkdown, /PARTIAL REPORT/);
    assert.match(done.reportMarkdown, /no citation inside "## Answer"/);
    assert.match(done.reportMarkdown, /no citation inside "## Findings"/);
    const bodyOnly = done.reportMarkdown.split('## Sources')[0];
    assert.ok(!/\[1\]/.test(bodyOnly), 'the gaps-only citation never appears as support in the saved body');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Quality gate: explicit output-format requirements (Phase 1.2) -----------

const TABLE_GOAL = 'Compare their free access, web-source citations, important limitations, and whether they require an account for two AI study tools. Provide a comparison table.';

test('a goal-requested comparison table with all requested dimensions passes the requirement check', () => {
  const body = '## Answer\nBoth tools were compared [1].\n\n## Findings\n| Free access | Web-source citations | Important limitations | Account required |\n| --- | --- | --- | --- |\n| Tool A | Yes | Sources cited per claim | Some gaps | Not checked |\n\n## Evidence gaps\n- None.';
  const { ok, violations } = checkGoalRequirements(TABLE_GOAL, body);
  assert.equal(ok, true, violations.join('; '));
});

test('a table missing a requested dimension is rejected and the violation names that dimension', () => {
  const body = '## Answer\nBoth tools were compared [1].\n\n## Findings\n| Free access | Important limitations |\n| --- | --- |\n| Tool A | Some gaps |\n\n## Evidence gaps\n- None.';
  const { ok, violations } = checkGoalRequirements(TABLE_GOAL, body);
  assert.equal(ok, false);
  assert.ok(violations.some((violation) => violation.includes('"web-source citations"')), `web-source dimension not named: ${violations.join('; ')}`);
  assert.ok(violations.some((violation) => violation.includes('account')), `account dimension not named: ${violations.join('; ')}`);
});

test('a goal that requests a table but gets no table is rejected; non-table goals are untouched', () => {
  const noTable = checkGoalRequirements(TABLE_GOAL, '## Answer\nSomething [1].\n\n## Findings\nNo table here at all.');
  assert.equal(noTable.ok, false);
  assert.ok(noTable.violations[0].includes('no Markdown table'));
  const plain = checkGoalRequirements('How do heat pumps perform in cold climates?', '## Answer\nAny prose answer.');
  assert.equal(plain.ok, true, 'goals without a table request are not subject to this check');
});

test('a cited comparison table with all requested dimensions passes the gate end-to-end', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask('Compare their free access, web-source citations, and important limitations for heat pump guides. Provide a comparison table.');
    const withTable = { ...deps, generate: async () => ({ text: '## Summary\nHeat pumps move heat rather than generating it [1]. Cold-climate field data supports this [2].\n\n## Findings\n| Free access | Web-source citations | Important limitations |\n| --- | --- | --- |\n| Guide A | Yes, cited sources included | Coverage thins below -20C [2] |\n\n## Evidence gaps\n- None.' }) };
    await executeTask({ task, ...withTable });
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.ok(!/PARTIAL REPORT/.test(done.reportMarkdown), 'the requested table report is a full report, not a partial');
    assert.match(done.reportMarkdown, /\| Free access \| Web-source citations \| Important limitations \|/, 'the requested comparison table survives validation');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Phase 5: Orbit intelligence --------------------------------------------

test('variant section headings are accepted without weakening citation rules (Phase 5)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const variant = {
      ...deps,
      generate: async () => ({
        text: '## Executive Summary\nHeat pumps move heat rather than generating it [1].\n\n## Key Findings\nField measurements below -20C support cold-climate use [2].\n\n## Evidence gaps\n- Cycle-degradation data is not covered by the retrieved sources.'
      })
    };
    await executeTask({ task, ...variant });
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'a heading variant must not fail the structure gate');
    assert.ok(!/PARTIAL REPORT/.test(done.reportMarkdown), 'a compliant variant draft is a full report');
    assert.match(done.reportMarkdown, /^## Answer$/m, 'aliases normalize to the canonical heading');
    assert.match(done.reportMarkdown, /^## Findings$/m);
    assert.ok((done.reportMarkdown.match(/\[\d+\]/g) || []).length >= 2, 'citations survive normalization');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkReportCompliance tolerates heading variants but still demands citations (Phase 5)', () => {
  const okBody = '## Executive Summary\nCharges in two hours [1].\n\n## Key Findings\nThe manual states two hours [1].\n\n## Evidence gaps\n- None.';
  assert.equal(checkReportCompliance(okBody, 1).ok, true);

  const noCitation = '## Executive Summary\nSome claim without a source.\n\n## Key Findings\nAnother unsourced claim.';
  const uncited = checkReportCompliance(noCitation, 1);
  assert.equal(uncited.ok, false, 'citation floors are unchanged by heading tolerance');
  assert.ok(uncited.reasons.some((reason) => reason.includes('no citations to the retrieved sources')));

  const noSections = 'Just prose with a citation [1] and no headings at all.';
  assert.equal(checkReportCompliance(noSections, 1).ok, false, 'a heading-less draft still fails');
});

// --- Phase 10: genuine end-to-end draft streaming ----------------------------
// The generate fake below behaves like the real streaming adapter: it calls
// onChunk for each piece WHILE producing, then returns the assembled text as
// the final payload — exactly what orbitStreamGenerate hands back.

const STREAM_PIECES = [
  '## Answer\n',
  'Heat pumps move heat rather than generating it [1]. ',
  'Field measurements below -20C showed strong performance [2].\n\n',
  '## Findings\n',
  'Heat pumps move heat rather than generating it, which is how they avoid burning fuel [1].\n\n',
  'Field measurements below -20C showed strong performance during defrost cycles [2].\n\n',
  '## Evidence gaps\n',
  '- Installer costs are not covered by the retrieved sources.'
];
const STREAM_TEXT = STREAM_PIECES.join('');

test('streamed chunks are persisted incrementally, in order, without duplicates, and the saved report is the assembled stream (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    let persistedMidStream = -1;
    const streamingGenerate = async (messages, options = {}) => {
      let text = '';
      for (const [index, piece] of STREAM_PIECES.entries()) {
        options.onChunk?.(piece);
        text += piece;
        if (index === 2) {
          // The FIRST pieces must already be in the event store while the
          // model is still generating — incremental forwarding, not
          // drain-then-return.
          persistedMidStream = store.getEvents(task.id, 0).filter((event) => event.type === 'report_chunk').length;
        }
      }
      return { text };
    };
    const result = await executeTask({ task, ...deps, generate: streamingGenerate, draftFlushChars: 40 });

    assert.ok(persistedMidStream >= 1, 'chunks reach the store BEFORE generation completes');

    const chunks = store.getEvents(task.id, 0).filter((event) => event.type === 'report_chunk');
    assert.ok(chunks.length > 1, 'text is split across multiple bounded rows, not one row per token and not one giant row');
    assert.ok(chunks.length < STREAM_PIECES.length, 'consecutive pieces are batched into shared rows');
    const seqs = chunks.map((event) => event.data.seq);
    assert.deepEqual(seqs, [...seqs].sort((left, right) => left - right), 'seq increases monotonically');
    assert.equal(new Set(seqs).size, seqs.length, 'no duplicate seq — no duplicated text');
    const rebuilt = chunks.map((event) => event.data.text).join('');
    assert.equal(rebuilt, STREAM_TEXT, 'order preserved exactly, nothing lost, nothing doubled');
    for (const event of chunks) {
      assert.ok(event.data.text.length <= 3000, 'every persisted row is bounded');
      assert.equal(event.data.attempt, task.attempt, 'chunks carry the attempt that produced them');
      assert.equal(event.data.draft, 1, 'first draft version');
    }

    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.ok(done.reportMarkdown.includes(rebuilt), 'the final saved report contains the exact assembled stream');
    assert.equal(result.removedUrls.length, 0, 'nothing in the streamed draft needed stripping');

    // Draft -> Verifying -> Completed, in that order, from real events.
    const types = store.getEvents(task.id, 0).map((event) => event.type);
    const writing = types.indexOf('writing');
    const firstChunk = types.indexOf('report_chunk');
    const validating = types.indexOf('validating');
    const completed = types.indexOf('completed');
    assert.ok(writing >= 0 && firstChunk > writing, 'the draft streams after writing starts');
    assert.ok(validating > firstChunk, 'verification happens AFTER generation, not during it');
    assert.ok(completed > validating, 'only then is the task completed');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rejected draft is reset and rewritten as a new draft version, then verified and completed (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const rejectedDraft = 'Happy to help! Ask me anything about heat pumps.';
    let calls = 0;
    const revisionGenerate = async (messages, options = {}) => {
      calls += 1;
      const text = calls === 1 ? rejectedDraft : STREAM_TEXT;
      const pieces = text.match(/[\s\S]{1,24}/g) || [];
      for (const piece of pieces) options.onChunk?.(piece);
      return { text };
    };
    const result = await executeTask({ task, ...deps, generate: revisionGenerate, draftFlushChars: 25 });

    assert.equal(calls, 2, 'the bounded rewrite ran exactly once');
    assert.equal(result.partial, undefined, 'the second draft passed — this is a full report');
    const events = store.getEvents(task.id, 0);
    const types = events.map((event) => event.type);
    const writings = events.filter((event) => event.type === 'writing');
    assert.equal(writings.length, 2, 'one writing event per draft version');
    assert.equal(writings[0].data.draft, 1);
    assert.equal(writings[1].data.draft, 2);
    const firstValidating = events.find((event) => event.type === 'validating');
    assert.ok(writings[1].id > firstValidating.id, 'the revision is requested only AFTER validation rejected draft 1');
    const v1 = events.filter((event) => event.type === 'report_chunk' && event.data.draft === 1);
    const v2 = events.filter((event) => event.type === 'report_chunk' && event.data.draft === 2);
    assert.ok(v1.length > 0 && v2.length > 0, 'both drafts streamed, each as its own version');
    assert.equal(types.filter((type) => type === 'validating').length, 2, 'the replacement was verified too');
    assert.ok(types.indexOf('validating') < types.lastIndexOf('writing'), 'Draft -> Verifying -> Revising order');

    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.ok(done.reportMarkdown.includes(STREAM_TEXT), 'the completed report is the validated replacement draft');
    assert.ok(!done.reportMarkdown.includes('Ask me anything'), 'the rejected draft is never saved as the answer');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('rejected drafts are never marked completed on their own (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    // Both drafts are chat-style: nothing streamed may end up as a final answer.
    const result = await executeTask({
      task, ...deps,
      generate: async (messages, options = {}) => {
        const text = 'Happy to help! Ask me anything about heat pumps.';
        for (const piece of text.match(/[\s\S]{1,20}/g) || []) options.onChunk?.(piece);
        return { text };
      },
      draftFlushChars: 20
    });
    assert.equal(result.formatFailures, 2, 'both drafts were rejected');
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'the honest PARTIAL report is what completes');
    assert.match(done.reportMarkdown, /PARTIAL REPORT/);
    assert.ok(!done.reportMarkdown.includes('Ask me anything'), 'no rejected draft text survives anywhere');
    assert.deepEqual(done.claims, [], 'no unverified claims are recorded');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cancellation during generation stops the stream promptly and keeps the received draft (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const firstPiece = '## Answer\nHeat pumps move heat rather than generating it [1].';
    const hangingGenerate = async (messages, options = {}) => {
      options.onChunk?.(firstPiece);
      await new Promise((resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal.reason || new Error('aborted')), { once: true });
      });
      return { text: 'never reached' };
    };
    const run = executeTask({ task, ...deps, generate: hangingGenerate, draftFlushChars: 10, draftCancelPollMs: 20 });
    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      if (store.getEvents(task.id, 0).some((event) => event.type === 'report_chunk')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    store.cancelTask(task.id); // exactly what the Cancel button does
    await assert.rejects(run, CancellationError);

    const events = store.getEvents(task.id, 0);
    assert.ok(events.some((event) => event.type === 'report_chunk'), 'text received before cancelling is kept');
    assert.ok(!events.some((event) => event.type === 'completed'), 'a cancelled run never completes');
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.CANCELLED);
    assert.equal(done.reportMarkdown, null, 'no incomplete report is ever saved');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a provider failure mid-stream keeps received chunks and fails honestly — no fallback, no false completion (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    const failingGenerate = async (messages, options = {}) => {
      options.onChunk?.('## Answer\n');
      options.onChunk?.('Some received text before the outage [1].');
      throw new AIProviderError('GROQ_UNAVAILABLE', 'Groq had a temporary problem. Try again in a moment.', 502);
    };
    await assert.rejects(
      executeTask({ task, ...deps, generate: failingGenerate, draftFlushChars: 5 }),
      /temporary problem/
    );
    const events = store.getEvents(task.id, 0);
    const chunks = events.filter((event) => event.type === 'report_chunk');
    assert.equal(chunks.map((event) => event.data.text).join(''), '## Answer\nSome received text before the outage [1].',
      'content received before the failure is not lost');
    assert.ok(!events.some((event) => event.type === 'completed'), 'an interrupted stream never completes');
    const done = store.getTask(task.id);
    assert.notEqual(done.status, TASK_STATUS.COMPLETED);
    assert.equal(done.reportMarkdown, null, 'no partial text is ever saved as a final report');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('empty or malformed chunks are ignored and an empty final report still fails honestly (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    await assert.rejects(
      executeTask({
        task, ...deps,
        generate: async (messages, options = {}) => {
          options.onChunk?.('');
          options.onChunk?.(null);
          options.onChunk?.('   ');
          return { text: '   ' };
        },
        draftFlushChars: 1
      }),
      /empty report/i
    );
    const chunks = store.getEvents(task.id, 0).filter((event) => event.type === 'report_chunk');
    assert.equal(chunks.length, 0, 'no empty rows are persisted');
    const done = store.getTask(task.id);
    assert.notEqual(done.status, TASK_STATUS.COMPLETED, 'empty output can never complete a task');
    assert.equal(done.reportMarkdown, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// --- Rate-limit retry (Groq free tier, 2026-12-18) ---------------------------
// Groq meters an 8000 tokens-per-minute window that normal Chat shares on
// the same key, so a draft request can be refused with GROQ_RATE_LIMITED
// even though the identical request succeeds seconds later (observed live:
// "try again in 10.75s"). The retry is deliberately narrow: same draft
// version, only while NOTHING has been streamed, waits out the provider's
// own delay, announces itself, and is bounded — everything else still fails
// honestly at once.
const COMPLIANT_REPORT = '## Summary\nHeat pumps move heat [1]. Cold-climate data exists [2].\n\n## Findings\nField measurements below -20C support cold-climate use [2].\n\n## Sources\n[1] https://example.com/heat-pumps\n[2] https://data.example.org/study';

test('a rate-limited draft request waits out the provider delay, retries the SAME draft, and completes with no duplicate text', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    let calls = 0;
    const rateLimitedThenOk = async (messages, options = {}) => {
      calls += 1;
      if (calls === 1) {
        // Groq refuses at REQUEST time: nothing streamed, nothing to keep.
        throw new AIProviderError('GROQ_RATE_LIMITED', 'Groq is limiting requests right now. Wait a moment, then try again.', 429, { retryAfterSec: 1, limitType: 'MINUTE' });
      }
      options.onChunk?.(COMPLIANT_REPORT);
      return { text: COMPLIANT_REPORT };
    };
    const startedAt = Date.now();
    await executeTask({ task, ...deps, generate: rateLimitedThenOk });
    const elapsed = Date.now() - startedAt;
    assert.equal(calls, 2, 'one refused attempt, then exactly one retry');
    assert.ok(elapsed >= 500, `the retry honours meta.retryAfterSec instead of hammering (waited ${elapsed}ms)`);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED, 'a transient rate limit must not kill a finished research run');
    const events = store.getEvents(task.id, 0);
    const chunks = events.filter((event) => event.type === 'report_chunk');
    assert.equal(chunks.map((event) => event.data.text).join(''), COMPLIANT_REPORT,
      'exactly one copy of the streamed report — the refused attempt contributed nothing');
    assert.ok(
      events.some((event) => event.type === 'writing' && /rate-limit/i.test(event.message || '')),
      'the wait is announced honestly on the timeline, not hidden'
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a rate limit AFTER text has already streamed fails honestly — no retry, received text kept (Phase 10)', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    let calls = 0;
    const failAfterChunks = async (messages, options = {}) => {
      calls += 1;
      options.onChunk?.('## Answer\n');
      options.onChunk?.('Partial received text [1].');
      throw new AIProviderError('GROQ_RATE_LIMITED', 'Groq is limiting requests right now. Wait a moment, then try again.', 429, { retryAfterSec: 1 });
    };
    await assert.rejects(
      executeTask({ task, ...deps, generate: failAfterChunks, draftFlushChars: 5 }),
      /limiting requests/
    );
    assert.equal(calls, 1, 'text already streamed can never be silently re-requested');
    const chunks = store.getEvents(task.id, 0).filter((event) => event.type === 'report_chunk');
    assert.equal(chunks.map((event) => event.data.text).join(''), '## Answer\nPartial received text [1].',
      'content received before the failure is not lost');
    const done = store.getTask(task.id);
    assert.notEqual(done.status, TASK_STATUS.COMPLETED, 'an interrupted stream never completes');
    assert.equal(done.reportMarkdown, null, 'no partial text is ever saved as a final report');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a non-rate-limit provider failure with nothing streamed is never retried', async () => {
  const { dir, store, startTask, deps } = setup();
  try {
    const task = startTask();
    let calls = 0;
    const alwaysDown = async () => {
      calls += 1;
      throw new AIProviderError('GROQ_UNAVAILABLE', 'Groq had a temporary problem. Try again in a moment.', 502);
    };
    await assert.rejects(executeTask({ task, ...deps, generate: alwaysDown }), /temporary problem/);
    assert.equal(calls, 1, 'only rate limits are retried — a downed provider fails honestly at once');
    const done = store.getTask(task.id);
    assert.notEqual(done.status, TASK_STATUS.COMPLETED);
    assert.equal(done.reportMarkdown, null);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the evidence block is budgeted and honest about trimmed article text (Phase 5)', () => {
  const sources = Array.from({ length: 5 }, (_, index) => ({
    title: `Source ${index}`,
    url: `https://example.com/${index}`,
    publisher: 'Example',
    domain: 'example.com',
    publishedAt: null,
    snippet: `Excerpt ${index}: heat pump evidence line. `.repeat(14),
    retrieval: 'fetched',
    pageTitle: `Page ${index}`,
    pageText: `Paragraph ${index} of article text. `.repeat(160),
    fetch: { status: 'ok' }
  }));
  const block = buildEvidenceBlock({ sources, maxEvidenceChars: 9000 });
  const json = block.split('\n')[1];
  assert.ok(json.length <= 9000, `evidence JSON must fit the budget, got ${json.length}`);
  for (let citation = 1; citation <= 5; citation += 1) {
    assert.ok(json.includes(`"citation":${citation}`), `source ${citation} must survive the budget`);
  }
  assert.match(
    json,
    /trimmed to fit the report-writing evidence budget|omitted here to fit the report-writing evidence budget/,
    'trimming must be stated honestly in the entry itself'
  );
  const unbudgeted = buildEvidenceBlock({ sources });
  assert.ok(unbudgeted.length > block.length, 'without a budget the full article text is included');
});
