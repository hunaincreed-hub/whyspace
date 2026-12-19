// Orbit Agents — report quality tests for the Phase 1.2 pipeline.
// Two DISTINCT layers are tested here:
//   1. Citation validation (executor.validateReport) — mechanical: which URLs
//      and citation IDs may appear in the report at all.
//   2. Evidence verification (verify.verifyClaims) — see verify.test.mjs for
//      the claim-support scenarios; this file covers structure, dedup,
//      retrieval status honesty, partial reports, and executor integration.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createTaskStore } from './store.mjs';
import {
  buildEditorNote,
  buildPartialGapReport,
  buildSourcesSection,
  collectCitedNumbers,
  executeTask,
  validateReport
} from './executor.mjs';
import { TASK_STATUS } from './taskContract.mjs';

const SOURCES = [
  { title: 'Plan pricing overview', url: 'https://example.com/pricing', publisher: 'Example', domain: 'example.com', publishedAt: null, snippet: 'The free tier allows 100 requests per day. The Plus plan costs $5 per month.' },
  { title: 'Rate limit notes', url: 'https://data.example.org/limits', publisher: 'Example Data', domain: 'data.example.org', publishedAt: null, snippet: 'Bursts up to 20 requests per second are permitted.' }
];

// --- Citation validation (mechanical) ---------------------------------------

// The validation editor note echoes what was removed, so body assertions look
// at the report before the note.
const bodyOf = (validated) => validated.body;

test('citation markers pointing at nonexistent sources are removed; numeric literals survive', () => {
  const draft = `## Summary
Excerpts show 100 daily requests [7] in the plan [2-5].

## Findings
The documented ceiling is [10,000] characters as of [2026] [1].`;

  const validated = validateReport(draft, SOURCES);
  assert.deepEqual(validated.removedCitationMarkers, ['[7]', '[2-5]']);
  assert.ok(!bodyOf(validated).includes('[7]'));
  assert.ok(!bodyOf(validated).includes('[2-5]'));
  assert.ok(bodyOf(validated).includes('[10,000]'), 'bracketed numeric literals are content, not citations');
  assert.ok(bodyOf(validated).includes('[2026]'), 'years in brackets are not citations');
  assert.ok(bodyOf(validated).includes('[1]'), 'valid citations remain');
  const note = buildEditorNote(validated, {});
  assert.match(note, /2 citation marker\(s\) referencing sources that do not exist/);
});

test('fabricated URLs are stripped by citation validation', () => {
  const draft = `## Answer
See https://fake.example/invented for details [1].`;
  const validated = validateReport(draft, SOURCES);
  assert.ok(!validated.body.includes('https://fake.example/invented'));
  assert.ok(validated.body.includes('[citation removed: unrecognized URL]'));
  assert.deepEqual(validated.removedUrls, ['https://fake.example/invented']);
  const note = buildEditorNote(validated, {});
  assert.match(note, /1 URL\(s\) not present in the evidence \(https:\/\/fake\.example\/invented\)/);
});

test('section headings are normalized to Answer / Findings / Evidence gaps; duplicates removed', () => {
  const draft = `## Summary
Costs are $5 per month [1].

## Findings
Bursts up to 20 requests per second are permitted [2].

## Findings
Bursts up to 20 requests per second are permitted [2].

## What could not be verified
Annual pricing is unknown.

## Summary
Duplicate answer heading.`;

  const validated = validateReport(draft, SOURCES);
  const body = bodyOf(validated);
  assert.equal((body.match(/^## Answer$/gm) || []).length, 1, 'Summary aliased to a single Answer');
  assert.equal((body.match(/^## Findings$/gm) || []).length, 1);
  assert.equal((body.match(/^## Evidence gaps$/gm) || []).length, 1, 'What could not be verified aliased to Evidence gaps');
  assert.ok(!/^## Summary$/m.test(body));
  assert.equal(validated.removedDuplicateHeadings.length, 2, 'the repeated Findings and Summary headings are both dropped');
});

test('repeated paragraphs and model-written source sections are removed once', () => {
  const draft = `## Answer
One plan exists [1].

One plan exists [1].

## Sources
[1] https://example.com/pricing
[1] https://example.com/pricing (duplicate row)`;

  const validated = validateReport(draft, SOURCES);
  assert.equal(validated.removedDuplicateParagraphs, 1);
  assert.equal(validated.strippedSourceSections, 1);
  assert.ok(!/^## Sources$/m.test(bodyOf(validated)), 'model source list stripped from the body');
  const note = buildEditorNote(validated, {});
  assert.match(note, /1 model-written source section\(s\) replaced by the canonical list/);
  assert.match(note, /1 duplicated paragraph\(s\) removed/);
});

test('claim-verification counts appear once in the compact editor note', () => {
  const note = buildEditorNote({ removedUrls: [], removedCitationMarkers: [], strippedSourceSections: 0, removedDuplicateHeadings: [], removedDuplicateParagraphs: 0 }, { labelledNotVerified: 2, labelledPartial: 1 });
  assert.match(note, /2 claim\(s\) marked "Not verified from available evidence"/);
  assert.match(note, /1 marked "Partially supported"/);
  assert.equal((note.match(/Not verified from available evidence/g) || []).length, 1, 'aggregate count only, no per-claim repetition');
});

// --- Canonical source list with honest retrieval status ----------------------

test('each source entry shows title, URL, and its real retrieval status', () => {
  const sources = [
    { title: 'Fetched page', url: 'https://example.com/a', domain: 'example.com', retrieval: 'fetched', pageText: 'x'.repeat(480), fetch: { status: 'ok' } },
    { title: 'Timed out page', url: 'https://example.com/b', domain: 'example.com', retrieval: 'snippet', snippet: 'excerpt', fetch: { status: 'timeout' } },
    { title: 'Excerpt only', url: 'https://example.com/c', domain: 'example.com', retrieval: 'snippet', snippet: 'excerpt', fetch: { status: 'disabled' } },
    { title: 'Not attempted', url: 'https://example.com/d', domain: 'example.com', retrieval: 'none', snippet: '', fetch: { status: 'not_attempted' } }
  ];
  const section = buildSourcesSection(sources, new Set([1, 3]));
  assert.match(section, /1\. \[Fetched page\]\(https:\/\/example\.com\/a\) — example\.com — _full page retrieved \(480 characters of article text\)_ — cited in the report body/);
  assert.match(section, /2\. \[Timed out page\]\(https:\/\/example\.com\/b\).*_page retrieval failed \(timed out\); search snippet retained_/);
  assert.match(section, /3\. \[Excerpt only\]\(https:\/\/example\.com\/c\).*_search-result excerpt only; the full page was not fetched \(page retrieval disabled\)_ — cited in the report body/);
  assert.match(section, /4\. \[Not attempted\]\(https:\/\/example\.com\/d\).*_search-result excerpt only; the full page was not fetched \(retrieval budget reached\)_ — not cited in the report body/);
  assert.ok(!/full page retrieved/.test(section.split('\n').slice(1, 2).join('\n')), 'only the actually fetched source claims retrieval');
});

test('buildSourcesSection deduplicates identical normalized URLs', () => {
  const section = buildSourcesSection([
    ...SOURCES,
    { title: 'Plan pricing overview again', url: 'https://example.com/pricing', domain: 'example.com', snippet: 'dup' }
  ]);
  assert.equal((section.match(/^\d+\./gm) || []).length, 2);
  assert.ok(!section.includes('again'));
});

test('collectCitedNumbers only counts citations that exist in the evidence', () => {
  const cited = collectCitedNumbers('Claim [1] and [2][7] plus [10,000].', SOURCES.length);
  assert.deepEqual([...cited].sort((a, b) => a - b), [1, 2]);
});

// --- Insufficient evidence: honest partial reports --------------------------

test('the deterministic gap report names the goal, subquestions, and attempts without claiming anything', () => {
  const report = buildPartialGapReport({
    goal: 'What are the character limits of Claude and Google AI Mode?',
    searchStatuses: [
      { query: 'claude character limit', status: 'SEARCH_ERROR', error: 'Search provider rate limited.' },
      { query: 'google ai mode limits', status: 'SEARCH_NO_RESULTS' }
    ],
    subquestions: ['What is the Claude message limit?', 'What is the Google AI Mode limit?']
  });
  assert.match(report, /^## Answer$/m);
  assert.match(report, /^## Evidence gaps$/m);
  assert.match(report, /PARTIAL REPORT/);
  assert.match(report, /remains unverified/);
  assert.match(report, /What is the Claude message limit\?/);
  assert.match(report, /Query "claude character limit": failed \(Search provider rate limited\.\)/);
  assert.match(report, /Query "google ai mode limits": search no results/);
  assert.ok(!/https?:\/\//.test(report), 'no URLs — nothing was retrieved');
  assert.ok(!/\[\d+\]/.test(report), 'no citations — nothing was verified');
});

// --- Executor integration: retrieval honesty, dedup, follow-ups -------------

const makeFixture = (planQueries) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-quality-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  const plan = { queries: planQueries, steps: ['Search', 'Write report'], source: 'model', notes: null };
  const startTask = () => {
    const task = store.createTask({ goal: 'What are the documented request limits?', plan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    return store.claimNext('quality-worker');
  };
  return { dir, store, startTask };
};

test('the same source returned by multiple queries (with tracking variants) is collected once', async () => {
  const { dir, store, startTask } = makeFixture(['limits query one', 'limits query two']);
  try {
    const task = startTask();
    const answers = {
      'limits query one': [{ title: 'Limits', url: 'https://example.com/limits', publisher: 'E', domain: 'example.com', snippet: '100 per day.' }],
      'limits query two': [
        { title: 'Limits (mirror)', url: 'https://www.example.com/limits/?utm_source=newsletter', publisher: 'E', domain: 'example.com', snippet: '100 per day.' },
        { title: 'Limits', url: 'https://example.com/limits', publisher: 'E', domain: 'example.com', snippet: '100 per day.' }
      ]
    };
    const result = await executeTask({
      task, store, owner: 'quality-worker',
      search: async (query) => ({ status: 'SEARCH_SUCCESS', sources: answers[query] || [] }),
      generate: async () => ({ text: '## Answer\nThe documented limit is 100 per day [1].\n\n## Findings\nBoth searches returned the same limits page [1].' }),
      healthCheck: async () => ({ status: 'ONLINE' }),
      retryDelayMs: 1
    });
    assert.equal(result.sourceCount, 1, 'www + trailing slash + utm variants collapse to one source');
    const done = store.getTask(task.id);
    assert.equal(done.sources.length, 1);
    assert.equal((done.reportMarkdown.match(/^## Sources$/gm) || []).length, 1);
    assert.equal((done.reportMarkdown.match(/^\d+\./gm) || []).length, 1);
    assert.equal(done.sources[0].retrieval, 'snippet', 'no fetchPage injected -> excerpt-only, labelled as such');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed query is recorded honestly and every source stays marked as unfetched excerpt', async () => {
  const { dir, store, startTask } = makeFixture(['failing query', 'working query']);
  try {
    const task = startTask();
    const result = await executeTask({
      task, store, owner: 'quality-worker',
      search: async (query) => {
        if (query === 'failing query') throw new Error('Search provider rate limited.');
        return { status: 'SEARCH_SUCCESS', sources: [{ title: 'Limits', url: 'https://example.com/limits', publisher: 'E', domain: 'example.com', snippet: 'The documented limit is 100 requests per day.' }] };
      },
      generate: async () => ({ text: '## Answer\nThe documented limit is 100 requests per day [1].\n\n## Findings\nThe documented limit of 100 requests per day comes from this excerpt [1].' }),
      healthCheck: async () => ({ status: 'ONLINE' }),
      retryDelayMs: 1
    });
    assert.equal(result.sourceCount, 1);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    const searchedEvent = store.getEvents(task.id, 0).find((event) => event.type === 'searched');
    const failedStatus = searchedEvent.data.searchStatuses.find((entry) => entry.query === 'failing query');
    assert.equal(failedStatus.status, 'SEARCH_ERROR');
    assert.match(failedStatus.error, /rate limited/);
    // Retrieval status: excerpt only, never implied as a fetched/read page.
    assert.match(done.reportMarkdown, /search-result excerpt only; the full page was not fetched/);
    assert.ok(!/fetched successfully|full page (was )?read|we (read|fetched) the page/i.test(done.reportMarkdown));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('subquestions without evidence trigger bounded follow-up searches', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-follow-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  try {
    const plan = {
      queries: ['robotics examples', 'machine learning techniques'],
      steps: ['Search', 'Write report'],
      source: 'model',
      notes: null,
      subquestions: [
        { question: 'What are robotics examples?', queries: ['robotics examples'] },
        { question: 'What machine learning techniques are used?', queries: ['machine learning techniques'] },
        { question: 'What are practical challenges?', queries: ['practical challenges'] }
      ]
    };
    const task = store.createTask({ goal: 'Research autonomous agents in industry today', plan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    const claimed = store.claimNext('quality-worker');
    const calls = [];
    const result = await executeTask({
      task: claimed, store, owner: 'quality-worker',
      search: async (query) => {
        calls.push(query);
        if (query === 'practical challenges') return { status: 'SEARCH_SUCCESS', sources: [{ title: 'Challenges', url: 'https://example.com/challenges', domain: 'example.com', snippet: 'Safety and cost remain the main practical challenges.' }] };
        return { status: 'SEARCH_SUCCESS', sources: [{ title: 'Robots', url: 'https://example.com/robots', domain: 'example.com', snippet: 'Robotic arms and autonomous mobile robots are common examples.' }] };
      },
      generate: async () => ({ text: '## Answer\nRobotic arms are a common example [1].\n\n## Findings\nSafety and cost remain the main practical challenges [2].' }),
      healthCheck: async () => ({ status: 'ONLINE' }),
      retryDelayMs: 1
    });
    assert.ok(calls.includes('practical challenges'), 'the unanswered subquestion gets a follow-up search');
    assert.equal(calls.filter((query) => query === 'practical challenges').length, 1, 'follow-up is bounded — one attempt');
    assert.ok(calls.length <= 4, `bounded total searches, got ${calls.length}`);
    const searchedEvents = store.getEvents(task.id, 0).filter((event) => event.type === 'searched');
    const statuses = searchedEvents.flatMap((event) => event.data.searchStatuses || []);
    const followup = statuses.find((entry) => entry.phase === 'followup');
    assert.ok(followup, 'follow-up recorded with its own phase');
    assert.equal(followup.subquestion, 'What are practical challenges?');
    assert.equal(result.sourceCount, 2);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('very thin evidence triggers a visible preliminary-report banner', async () => {
  const { dir, store, startTask } = makeFixture(['thin query']);
  try {
    const task = startTask();
    await executeTask({
      task, store, owner: 'quality-worker',
      search: async () => ({ status: 'SEARCH_SUCCESS', sources: [{ title: 'Thin', url: 'https://example.com/thin', domain: 'example.com', snippet: 'tiny' }] }),
      generate: async () => ({ text: '## Answer\nAlmost nothing was retrieved [1].\n\n## Findings\nThe retrieved excerpt is tiny [1].' }),
      healthCheck: async () => ({ status: 'ONLINE' }),
      retryDelayMs: 1
    });
    const done = store.getTask(task.id);
    assert.match(done.reportMarkdown, /Treat this report as preliminary/);
    assert.match(done.reportMarkdown, /very little evidence was retrieved/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a subquestion whose search results are never cited is reported explicitly under Evidence gaps', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'orbit-uncited-'));
  const store = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  try {
    const plan = {
      queries: ['robotics examples', 'pirate ships 1699'],
      steps: ['Search', 'Write report'],
      source: 'model',
      notes: null,
      subquestions: [
        { question: 'What are robotics examples?', queries: ['robotics examples'] },
        { question: 'How many pirate ships sailed in 1699?', queries: ['pirate ships 1699'] }
      ]
    };
    const task = store.createTask({ goal: 'Research autonomous robots today', plan });
    store.updateTask(task.id, { status: TASK_STATUS.QUEUED });
    const claimed = store.claimNext('quality-worker');
    const result = await executeTask({
      task: claimed, store, owner: 'quality-worker',
      search: async (query) => ({
        status: 'SEARCH_SUCCESS',
        sources: query === 'robotics examples'
          ? [{ title: 'Robots', url: 'https://example.com/robots', domain: 'example.com', snippet: 'Robotic arms are common industrial examples.' }]
          : [{ title: 'Pirate ships', url: 'https://example.com/pirates', domain: 'example.com', snippet: 'A museum recreated a1699 merchant sailing ship.' }]
      }),
      // The model answers only from the relevant bucket and never cites [2]:
      // an off-topic search hit must not become evidence that answers the goal.
      generate: async () => ({ text: '## Answer\nRobotic arms are a common industrial example [1].\n\n## Findings\nThe retrieved evidence supports that example [1].' }),
      healthCheck: async () => ({ status: 'ONLINE' }),
      retryDelayMs: 1
    });
    assert.equal(result.sourceCount, 2);
    const done = store.getTask(task.id);
    assert.equal(done.status, TASK_STATUS.COMPLETED);
    assert.match(done.reportMarkdown, /## Evidence gaps/, 'the executor adds the canonical gap section even when the model omits it');
    assert.match(
      done.reportMarkdown,
      /Subquestion "How many pirate ships sailed in 1699\?" is not answered by any cited claim in this report \(its search results were not used as evidence in this report\)/,
      'irrelevant search hits must not count as an answer — the gap is stated explicitly'
    );
    assert.ok(!/\[2\]/.test(done.reportMarkdown.split('## Sources')[0]), 'the uncited source is never cited in the body');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
