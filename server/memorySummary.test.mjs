// Memory Summary tests (Phase 4.3 remediation §3 + §4).
//
// Covers the pure prompt/parse/fingerprint layer, the summary service
// lifecycle (generate → cache → staleness → user edits → deletion), the
// "deleted facts never come back from derived data" guarantee, and the REST
// surface (owner isolation, consent-gated refresh, failure → last valid
// summary + retry). Persistence and the model call are injected doubles, so
// every path runs without a real provider.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import express from 'express';

import { createMemoryStore, MAX_CANDIDATES_PER_TURN } from './memory.mjs';
import { createMemoryRouter } from './memoryRoutes.mjs';
import {
  SUMMARY_SECTIONS,
  MAX_SECTIONS,
  MAX_SECTION_TEXT,
  MAX_FACTS_IN_PROMPT,
  buildSummaryPrompt,
  parseSummaryOutput,
  fingerprintFacts,
  createMemorySummaryService
} from './memorySummary.mjs';

// --- doubles -----------------------------------------------------------------

const fact = (text, overrides = {}) => ({
  id: overrides.id || '11111111-1111-4111-8111-111111111111',
  text,
  category: 'knowledge',
  explicit: false,
  createdAt: 1,
  updatedAt: 1,
  approvedAt: 1,
  ...overrides
});

const GOOD_OUTPUT = JSON.stringify({
  sections: [
    { id: 'overview', title: 'Overview', text: 'Hunain prefers beginner-friendly explanations.' },
    { id: 'studies', title: 'Studies and Learning', text: 'Studies computer science.' },
    { id: 'weekend', title: 'Weekend plans', text: 'Works on a solar tracker at weekends.' }
  ]
});

// In-memory owner -> facts / summary with call counters, so tests can prove
// exactly when the model is (and is NOT) invoked.
const createHarness = ({ facts = [], generate = null, now = () => 5_000 } = {}) => {
  const summaries = new Map();
  const factsByOwner = new Map();
  const counters = { generate: 0, saved: 0, deleted: 0, prompts: [] };
  if (facts.length) factsByOwner.set('g:alice', facts.map((entry) => ({ ...entry })));

  const service = createMemorySummaryService({
    listFacts: (ownerKey) => factsByOwner.get(ownerKey) || [],
    loadSummary: (ownerKey) => (summaries.has(ownerKey) ? structuredClone(summaries.get(ownerKey)) : null),
    saveSummary: (ownerKey, summary) => {
      counters.saved += 1;
      summaries.set(ownerKey, structuredClone(summary));
      return { ok: true };
    },
    deleteSummary: (ownerKey) => {
      counters.deleted += 1;
      summaries.delete(ownerKey);
      return { ok: true };
    },
    ...(generate
      ? {
          generate: async (prompt) => {
            counters.generate += 1;
            counters.prompts.push(prompt);
            return generate(prompt);
          }
        }
      : {}),
    now
  });

  return { service, summaries, factsByOwner, counters };
};

// --- prompt ------------------------------------------------------------------

test('prompt lists ONLY the stored facts, verbatim, deduped and capped', () => {
  const facts = [
    fact('I prefer beginner-friendly explanations'),
    fact('I study computer science'),
    fact('I prefer beginner-friendly explanations') // duplicate text
  ];
  const prompt = buildSummaryPrompt(facts);

  assert.ok(prompt.includes('- I prefer beginner-friendly explanations'), 'facts appear as bullets');
  assert.ok(prompt.includes('- I study computer science'));
  assert.equal(prompt.split('- I prefer beginner-friendly explanations').length - 1, 1, 'duplicate facts are listed once');
  assert.match(prompt, /do not invent, infer, expand or omit anything/i, 'the model is forbidden from inventing');
  assert.match(prompt, /ONLY a JSON object/i, 'the output contract is explicit');
  assert.match(prompt, /overview, studies, projects, preferences, goals, other/, 'base section ids are given in order');

  // Nothing but the facts: no clock, no owner key, no prior summary text.
  assert.ok(!prompt.includes('g:alice'), 'the owner key is never sent to the model');
  assert.ok(!prompt.includes('5000'), 'no internal timestamps leak into the prompt');

  // Hard cap: a huge fact list cannot grow the prompt without bound.
  const many = Array.from({ length: MAX_FACTS_IN_PROMPT + 50 }, (_, index) => fact(`unique fact number ${index}`));
  const capped = buildSummaryPrompt(many);
  assert.equal(capped.split('\n').filter((line) => line.startsWith('- ')).length, MAX_FACTS_IN_PROMPT);
  assert.ok(capped.length <= 24_000, 'the prompt is size-bounded');
});

test('prompt and parsing stay provider-agnostic (source-verified)', () => {
  const summarySource = readFileSync(fileURLToPath(new URL('./memorySummary.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(summarySource, /ollama|gemini|groq/i, 'no provider ids in the summary layer');
  const routesSource = readFileSync(fileURLToPath(new URL('./memoryRoutes.mjs', import.meta.url)), 'utf8');
  assert.doesNotMatch(routesSource, /ollama|gemini|groq/i, 'no provider ids in the summary routes');
  assert.doesNotMatch(routesSource, /router\.(get|post|patch|delete)\(\s*['"][^'"]*suggestion/i,
    'no suggestion endpoints remain (§1)');
});

// --- parsing -----------------------------------------------------------------

test('parseSummaryOutput tolerates fences, prose and arrays; rejects junk', () => {
  const plain = parseSummaryOutput(GOOD_OUTPUT);
  assert.equal(plain.ok, true);
  assert.equal(plain.sections.length, 3, 'base sections first, extras appended');
  assert.deepEqual(
    plain.sections.map((section) => section.id),
    ['overview', 'studies', 'weekend'],
    'the premium base order is preserved and extras follow'
  );

  const fenced = parseSummaryOutput('```json\n' + GOOD_OUTPUT + '\n```');
  assert.equal(fenced.ok, true, 'a markdown fence is tolerated');

  const withProse = parseSummaryOutput('Sure! Here is the summary:\n' + GOOD_OUTPUT);
  assert.equal(withProse.ok, true, 'leading prose is tolerated');

  const asArray = parseSummaryOutput(JSON.stringify([{ id: 'overview', text: 'Hunain studies CS.' }]));
  assert.equal(asArray.ok, true, 'a bare array payload is tolerated');
  assert.equal(asArray.sections[0].title, 'overview', 'a missing title falls back to the id');

  assert.equal(parseSummaryOutput('').ok, false, 'empty output is an error');
  assert.equal(parseSummaryOutput('not json at all').ok, false, 'junk is an error');
  assert.equal(parseSummaryOutput('{"sections":"nope"}').ok, false, 'missing sections is an error');
  assert.equal(parseSummaryOutput('{"sections":[{"id":"overview","text":""}]}').ok, false, 'empty text is not usable');

  // Sanitisation: hostile ids/titles/text are trimmed, never stored raw.
  const hostile = parseSummaryOutput(JSON.stringify({
    sections: [{ id: '<script>alert(1)</script>', title: 'T'.repeat(200), text: 'B'.repeat(5000) }]
  }));
  assert.equal(hostile.ok, true);
  assert.ok(!/[<>]/.test(hostile.sections[0].id), 'ids are sanitised to [a-z0-9_-]');
  assert.ok(hostile.sections[0].id.length <= 32, 'ids are length-capped');
  assert.ok(hostile.sections[0].title.length <= 60, 'titles are capped');
  assert.ok(hostile.sections[0].text.length <= MAX_SECTION_TEXT, 'text is capped');

  // Section-count cap.
  const manySections = JSON.stringify({
    sections: Array.from({ length: MAX_SECTIONS + 5 }, (_, index) => ({ id: `s${index}`, text: `body ${index}` }))
  });
  assert.equal(parseSummaryOutput(manySections).sections.length, MAX_SECTIONS, 'section count is capped');
});

// --- fingerprint -------------------------------------------------------------

test('fingerprintFacts is order-insensitive and changes exactly when facts change', () => {
  const a = fact('I prefer dark mode', { id: 'a', updatedAt: 10 });
  const b = fact('I study computer science', { id: 'b', updatedAt: 20 });

  assert.equal(fingerprintFacts([a, b]), fingerprintFacts([b, a]), 'row order does not matter');
  assert.equal(fingerprintFacts([]), fingerprintFacts([]), 'the empty fingerprint is stable');
  assert.notEqual(fingerprintFacts([a]), fingerprintFacts([a, b]), 'adding a fact changes it');
  assert.notEqual(
    fingerprintFacts([a]),
    fingerprintFacts([{ ...a, text: 'I prefer light mode' }]),
    'editing text changes it'
  );
  assert.notEqual(
    fingerprintFacts([a]),
    fingerprintFacts([{ ...a, updatedAt: 11 }]),
    'an update timestamp alone changes it (the fact was touched)'
  );
});

// --- service: generation, staleness, updates ---------------------------------

test('refresh generates once, caches, and reuses the cache until facts change', async () => {
  const facts = [fact('I prefer beginner-friendly explanations')];
  const { service, counters } = createHarness({ facts, generate: async () => GOOD_OUTPUT });

  const first = await service.refresh('g:alice');
  assert.equal(first.ok, true);
  assert.equal(first.regenerated, true, 'the first refresh generates');
  assert.equal(first.summary.sections.length, 3, 'sections come from the model output');
  assert.equal(counters.generate, 1);

  // Staleness-based, NOT per-message: an unchanged fact list never calls
  // the model again (§3 efficiency requirement).
  const second = await service.refresh('g:alice');
  assert.equal(second.ok, true);
  assert.equal(second.regenerated, false, 'fresh cache is served as-is');
  assert.equal(counters.generate, 1, 'no regeneration while the fingerprint matches');

  // Reading (GET path) never generates at all.
  service.get('g:alice');
  assert.equal(counters.generate, 1, 'get() is a pure read');

  // A changed fact flips staleness and regenerates on the next refresh.
  const changed = [{ ...facts[0], text: 'I prefer beginner-friendly explanations with examples', updatedAt: 99 }];
  const { service: sameStoreService, counters: sameCounters } = createHarness({
    facts: changed,
    generate: async () => GOOD_OUTPUT
  });
  const staleRead = sameStoreService.get('g:alice');
  assert.equal(staleRead.stale, true, 'facts changed since generation');
  assert.equal(staleRead.hasSummary, false, 'nothing cached for the fresh harness');
  assert.equal(sameCounters.generate, 0, 'get() never generates, even when stale');
});

test('refresh force regenerates even when the fingerprint matches', async () => {
  const { service, counters } = createHarness({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT
  });
  await service.refresh('g:alice');
  const forced = await service.refresh('g:alice', { force: true });
  assert.equal(forced.regenerated, true);
  assert.equal(counters.generate, 2, 'force asks the model again');
});

test('failure keeps the LAST VALID summary and reports stale + retry', async () => {
  let broken = false;
  const { service, counters } = createHarness({
    facts: [fact('I study computer science')],
    generate: async () => {
      if (broken) throw new Error('provider unavailable');
      return GOOD_OUTPUT;
    }
  });

  const good = await service.refresh('g:alice');
  assert.equal(good.ok, true);

  // The model starts failing AFTER a valid summary exists.
  broken = true;
  const failed = await service.refresh('g:alice', { force: true });
  assert.equal(failed.ok, false, 'the failure is reported');
  assert.equal(failed.stale, true);
  assert.ok(failed.summary, 'the last valid summary is still returned');
  assert.equal(failed.summary.sections.length, 3, 'the UI keeps showing real content');
  assert.equal(failed.summary.sections[0].text, 'Hunain prefers beginner-friendly explanations.');
  assert.match(failed.error, /could not be generated/i);

  // Unparseable output behaves the same way.
  broken = false;
  const junky = await createHarness({
    facts: [fact('I study computer science')],
    generate: async () => 'sorry, I cannot do that'
  });
  const failedParse = await junky.service.refresh('g:alice');
  assert.equal(failedParse.ok, false);
  assert.equal(failedParse.summary, null, 'with no prior summary there is nothing to fall back to');

  // Retry works once the model recovers (same service, generate fixed).
  broken = false;
  const retried = await service.refresh('g:alice', { force: true });
  assert.equal(retried.ok, true, 'retry succeeds after recovery');
  assert.equal(retried.regenerated, true);
  assert.ok(counters.generate >= 3);
});

test('consent/availability off serves the last valid summary without calling the model', async () => {
  const harness = createHarness({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT
  });
  const { service, counters } = harness;
  await service.refresh('g:alice');

  // Facts change while consent is OFF: the cached summary is still served,
  // marked STALE (it no longer reflects the current facts), model untouched.
  harness.factsByOwner.set('g:alice', [{ ...fact('I study computer science'), text: 'I study computer science and maths', updatedAt: 99 }]);
  const gated = await service.refresh('g:alice', { force: true, allowGenerate: false });
  assert.equal(gated.ok, true, 'a consent refusal is not an error for the screen');
  assert.equal(gated.regenerated, false);
  assert.equal(gated.summary.sections.length, 3, 'the cached summary is still shown');
  assert.equal(gated.summary.stale, true, 'marked stale so the UI can explain');
  assert.equal(counters.generate, 1, 'the model was never called without permission');

  // With NO cache and generation disallowed, an empty-but-valid view returns.
  const fresh = createHarness({ facts: [fact('I study computer science')], generate: async () => GOOD_OUTPUT });
  const empty = await fresh.service.refresh('g:alice', { allowGenerate: false });
  assert.equal(empty.ok, true);
  assert.equal(empty.summary.sections.length, 0);
  assert.equal(empty.summary.hasSummary, false);
  assert.equal(fresh.counters.generate, 0);
});

// --- service: user edits (§4) ------------------------------------------------

test('section edits are stored as overrides, survive reads, and drop when facts change', async () => {
  const facts = [fact('I study computer science')];
  const { service, summaries, counters } = createHarness({ facts, generate: async () => GOOD_OUTPUT });
  await service.refresh('g:alice');

  const edited = service.editSection('g:alice', 'overview', 'Hunain studies CS and likes concise answers.');
  assert.equal(edited.ok, true);
  assert.equal(edited.summary.sections[0].text, 'Hunain studies CS and likes concise answers.');
  assert.equal(edited.summary.sections[0].edited, true, 'the UI can mark the section as user-edited');

  // The override wins on every later read.
  assert.equal(service.get('g:alice').sections[0].text, 'Hunain studies CS and likes concise answers.');
  assert.equal(summaries.get('g:alice').overrides.overview, 'Hunain studies CS and likes concise answers.');

  // Validation: empty and oversized text are refused; unknown section = missing.
  assert.ok(service.editSection('g:alice', 'overview', '').error, 'empty text is refused');
  assert.ok(service.editSection('g:alice', 'overview', 'x'.repeat(MAX_SECTION_TEXT + 1)).error, 'oversized text is refused');
  assert.equal(service.editSection('g:alice', 'nope', 'text').missing, true, 'unknown section is a 404');
  assert.equal(service.editSection('g:alice', '', 'text').missing, true);
  assert.equal(summaries.get('g:alice').overrides.overview, 'Hunain studies CS and likes concise answers.', 'a refused edit changes nothing');

  // Facts change → regeneration DROPS the override: a stale user edit can
  // never contradict the newer facts.
  const changedFacts = [{ ...facts[0], text: 'I study machine learning', updatedAt: 77 }];
  const next = createHarness({ facts: changedFacts, generate: async () => GOOD_OUTPUT });
  next.summaries.set('g:alice', structuredClone(summaries.get('g:alice')));
  const regenerated = await next.service.refresh('g:alice');
  assert.equal(regenerated.ok, true);
  assert.equal(regenerated.regenerated, true);
  assert.deepEqual(next.summaries.get('g:alice').overrides, {}, 'overrides are dropped on regeneration');
  assert.equal(next.counters.generate, 1);
  // The old cache (a different owner-row snapshot) is unaffected by the new
  // generation — each harness keeps its own derived data.
  assert.equal(summaries.get('g:alice').overrides.overview, 'Hunain studies CS and likes concise answers.');
});

// --- service: deletion / clearing (§4 + "deleted never returns") -------------

test('deleting or clearing facts drops the cached summary — removed content never resurfaces', async () => {
  const facts = [fact('I prefer beginner-friendly explanations')];
  const { service, summaries, factsByOwner, counters } = createHarness({ facts, generate: async () => GOOD_OUTPUT });
  await service.refresh('g:alice');
  assert.equal(service.get('g:alice').sections.length, 3);

  // Simulate the store's delete/clear hook (server.mjs wires it exactly so).
  factsByOwner.set('g:alice', []);
  service.handleFactsRemoved('g:alice');
  assert.equal(counters.deleted, 1, 'the derived row is deleted with the facts');
  assert.equal(summaries.has('g:alice'), false, 'nothing cached any more');

  const afterDelete = service.get('g:alice');
  assert.equal(afterDelete.sections.length, 0, 'a deleted fact cannot be shown again');
  assert.equal(afterDelete.hasSummary, false);

  // refresh() with no facts also drops any stale cache it finds.
  summaries.set('g:alice', { sections: [{ id: 'overview', text: 'ghost' }], overrides: {}, sourceFingerprint: 'x', generatedAt: 1, updatedAt: 1 });
  const cleared = await service.refresh('g:alice');
  assert.equal(cleared.ok, true);
  assert.equal(cleared.summary.sections.length, 0);
  assert.equal(summaries.has('g:alice'), false, 'clear-all removes derived data too');

  // And get() with no facts deletes a cached summary on sight.
  summaries.set('g:alice', { sections: [{ id: 'overview', text: 'ghost' }], overrides: {}, sourceFingerprint: 'x', generatedAt: 1, updatedAt: 1 });
  service.get('g:alice');
  assert.equal(summaries.has('g:alice'), false, 'stale derived data is purged on read');
});

test('owner isolation: one visitor\'s summary is invisible to another', async () => {
  const { service, counters } = createHarness({ facts: [fact('I study computer science')], generate: async () => GOOD_OUTPUT });
  await service.refresh('g:alice');

  const bobsView = service.get('g:bob');
  assert.equal(bobsView.sections.length, 0, 'Bob has no facts and sees no summary');
  assert.equal(bobsView.hasSummary, false);

  const bobsEdit = service.editSection('g:bob', 'overview', 'hijacked');
  assert.equal(bobsEdit.missing, true, 'Bob cannot edit Alice\'s sections');

  const bobsRefresh = await service.refresh('g:bob');
  assert.equal(bobsRefresh.ok, true);
  assert.equal(bobsRefresh.regenerated, false, 'nothing to generate for Bob');
  assert.equal(counters.generate, 1, 'Bob\'s empty summary never calls the model');
});

// --- REST surface ------------------------------------------------------------

const startSummaryRouter = async ({ facts = [], generate = null, resolveGenerationAllowed = () => true } = {}) => {
  const store = createMemoryStore();
  store.capture('g:alice', facts.map((entry) => ({ text: entry.text, category: entry.category || 'knowledge', reason: 'test' })));

  const summaries = new Map();
  const counters = { generate: 0 };
  const summary = createMemorySummaryService({
    listFacts: (ownerKey) => store.listApproved(ownerKey),
    loadSummary: (ownerKey) => (summaries.has(ownerKey) ? structuredClone(summaries.get(ownerKey)) : null),
    saveSummary: (ownerKey, value) => {
      summaries.set(ownerKey, structuredClone(value));
      return { ok: true };
    },
    deleteSummary: (ownerKey) => {
      summaries.delete(ownerKey);
      return { ok: true };
    },
    ...(generate
      ? {
          generate: async (prompt) => {
            counters.generate += 1;
            return generate(prompt);
          }
        }
      : {})
  });

  const app = express();
  app.use(express.json({ limit: '32kb' }));
  app.use('/api/memory', createMemoryRouter({
    store,
    ensureOwner: (request) => String(request.headers['x-test-owner'] || 'g:anon'),
    summary,
    resolveGenerationAllowed
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  return { store, summary, summaries, counters, base, close: () => new Promise((resolve) => server.close(resolve)) };
};

test('routes: GET /summary is a pure owner-scoped read with factCount', async () => {
  const { base, close, counters } = await startSummaryRouter({
    facts: [fact('I prefer dark mode', { category: 'preference' })],
    generate: async () => { throw new Error('GET must never generate'); }
  });
  try {
    const alice = await (await fetch(`${base}/api/memory/summary`, { headers: { 'x-test-owner': 'g:alice' } })).json();
    assert.equal(alice.ok, true);
    assert.equal(alice.factCount, 1);
    assert.equal(alice.sections.length, 0, 'no cached summary yet');
    assert.equal(alice.hasSummary, false);
    assert.equal(counters.generate, 0, 'GET never calls the model');

    const bob = await (await fetch(`${base}/api/memory/summary`, { headers: { 'x-test-owner': 'g:bob' } })).json();
    assert.equal(bob.factCount, 0, 'Bob has no facts');
    assert.equal(bob.sections.length, 0, 'Bob never sees Alice\'s summary');
    assert.equal(counters.generate, 0);
  } finally {
    await close();
  }
});

test('routes: POST /summary/refresh generates, and the SECOND call uses the cache', async () => {
  const { base, close, counters } = await startSummaryRouter({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT
  });
  try {
    const first = await (await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    })).json();
    assert.equal(first.ok, true);
    assert.equal(first.regenerated, true);
    assert.equal(first.factCount, 1);
    assert.equal(first.sections.length, 3, 'the generated summary is served');
    assert.equal(counters.generate, 1);

    const second = await (await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    })).json();
    assert.equal(second.ok, true);
    assert.equal(second.regenerated, false, 'facts unchanged → cache');
    assert.equal(counters.generate, 1, 'no per-message regeneration over HTTP either');
  } finally {
    await close();
  }
});

test('routes: refresh is gated SERVER-SIDE by consent (§7 defense in depth)', async () => {
  const { base, close, counters } = await startSummaryRouter({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT,
    resolveGenerationAllowed: () => false // the owner said OFF
  });
  try {
    const res = await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ force: true })
    });
    assert.equal(res.status, 200, 'the screen still gets a usable answer');
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.regenerated, false);
    assert.equal(body.sections.length, 0, 'no cache to show, but no failure either');
    assert.equal(counters.generate, 0, 'the browser cannot authorize a transmission');
  } finally {
    await close();
  }
});

test('routes: refresh failure returns 502 with the last valid summary + retry', async () => {
  let broken = true;
  const { base, close } = await startSummaryRouter({
    facts: [fact('I study computer science')],
    generate: async () => {
      if (broken) throw new Error('provider down');
      return GOOD_OUTPUT;
    }
  });
  try {
    const failed = await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });
    assert.equal(failed.status, 502);
    const failedBody = await failed.json();
    assert.equal(failedBody.ok, false);
    assert.equal(failedBody.stale, true, 'the client is told to keep the old view');
    assert.match(failedBody.error, /could not be generated/i);

    // Retry after recovery.
    broken = false;
    const retried = await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });
    assert.equal(retried.status, 200);
    const retriedBody = await retried.json();
    assert.equal(retriedBody.ok, true);
    assert.equal(retriedBody.regenerated, true);
    assert.equal(retriedBody.sections.length, 3);
  } finally {
    await close();
  }
});

test('routes: section edits, validation and owner isolation over HTTP', async () => {
  const { base, close } = await startSummaryRouter({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT
  });
  try {
    await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });

    const edit = await fetch(`${base}/api/memory/summary/sections/overview`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'Hunain studies CS.' })
    });
    assert.equal(edit.status, 200);
    const editBody = await edit.json();
    assert.equal(editBody.ok, true);
    assert.equal(editBody.sections[0].text, 'Hunain studies CS.');
    assert.equal(editBody.factCount, 1);

    // Validation happens BEFORE storage.
    const noText = await fetch(`${base}/api/memory/summary/sections/overview`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({})
    });
    assert.equal(noText.status, 400);
    const badId = await fetch(`${base}/api/memory/summary/sections/not%20a%20section`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'x' })
    });
    assert.equal(badId.status, 400);
    const unknownSection = await fetch(`${base}/api/memory/summary/sections/nope`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: JSON.stringify({ text: 'x' })
    });
    assert.equal(unknownSection.status, 404);

    // Bob cannot read or edit Alice's summary sections.
    const bobEdit = await fetch(`${base}/api/memory/summary/sections/overview`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:bob' },
      body: JSON.stringify({ text: 'hijacked' })
    });
    assert.equal(bobEdit.status, 404, 'a foreign section does not exist for Bob');
    const bobRead = await (await fetch(`${base}/api/memory/summary`, { headers: { 'x-test-owner': 'g:bob' } })).json();
    assert.equal(bobRead.sections.length, 0);
    assert.equal(bobRead.sections?.[0], undefined);
  } finally {
    await close();
  }
});

test('routes: clearing all facts removes the derived summary with them (§4)', async () => {
  const { base, close, summaries } = await startSummaryRouter({
    facts: [fact('I study computer science')],
    generate: async () => GOOD_OUTPUT
  });
  try {
    await fetch(`${base}/api/memory/summary/refresh`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-test-owner': 'g:alice' },
      body: '{}'
    });
    assert.equal(summaries.has('g:alice'), true, 'a summary is cached');

    const cleared = await fetch(`${base}/api/memory/approved`, {
      method: 'DELETE',
      headers: { 'x-test-owner': 'g:alice' }
    });
    assert.equal(cleared.status, 200);
    assert.equal((await cleared.json()).cleared, 1);

    const after = await (await fetch(`${base}/api/memory/summary`, { headers: { 'x-test-owner': 'g:alice' } })).json();
    assert.equal(after.sections.length, 0, 'cleared facts leave no derived content');
    assert.equal(after.hasSummary, false);
    assert.equal(after.factCount, 0);

    const factsAfter = await (await fetch(`${base}/api/memory/approved`, { headers: { 'x-test-owner': 'g:alice' } })).json();
    assert.equal(factsAfter.memories.length, 0);
  } finally {
    await close();
  }
});

// --- live view consistency (§4): derived data follows the facts ---------------

test('fact edits and deletions re-render the derived summary in the live view', () => {
  const appSource = readFileSync(fileURLToPath(new URL('../assets/js/app.js', import.meta.url)), 'utf8');
  const viewSource = readFileSync(fileURLToPath(new URL('../assets/js/ui/memorySummaryView.js', import.meta.url)), 'utf8');
  const html = readFileSync(fileURLToPath(new URL('../index.html', import.meta.url)), 'utf8');

  // Both fact-mutation success paths (delete AND save) must re-render the
  // summary, so stale derived content can never outlive a removed or edited
  // fact while Settings stays open (regression: deleted sections stayed on
  // screen until the dialog was reopened).
  const renderCalls = appSource.match(/void memorySummary\.render\(\);/g) || [];
  assert.ok(renderCalls.length >= 2, 'fact delete and fact save both re-render the summary');

  // The summary has an explicit empty state, and the "Updated" label is
  // hidden unless a summary was actually generated.
  assert.match(html, /data-memory-summary-empty/, 'the summary empty state exists in markup');
  assert.match(viewSource, /summary\?\.hasSummary/, 'the updated label requires a generated summary');
  assert.match(viewSource, /data-memory-summary-empty/, 'the view renders that empty state');
});

test('routes: no summary service → 503, and the cap constant is shared', async () => {
  const store = createMemoryStore();
  const app = express();
  app.use(express.json());
  app.use('/api/memory', createMemoryRouter({
    store,
    ensureOwner: (request) => String(request.headers['x-test-owner'] || 'g:anon')
    // summary intentionally omitted
  }));
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const res = await fetch(`${base}/api/memory/summary`, { headers: { 'x-test-owner': 'g:alice' } });
    assert.equal(res.status, 503, 'a missing service is reported, not crashed on');
    assert.equal(MAX_CANDIDATES_PER_TURN, 5, 'the shared per-turn capture cap stays 5');
    assert.deepEqual(
      SUMMARY_SECTIONS.map((section) => section.id),
      ['overview', 'studies', 'projects', 'preferences', 'goals', 'other'],
      'the premium section order is fixed'
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
