// Orbit Agents — view-layer regression tests (pure helpers, no DOM).
// These pin the correctness fixes in orbitView.js:
//   - report rendering (citations, verification badges, partial banner,
//     comparison tables, escaping),
//   - event accumulation (a poll returning only new events must never drop
//     the already-collected timeline),
//   - status/claim chip mappings for every task state.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CLAIM_META,
  claimMeta,
  draftKey,
  draftPhase,
  formatDuration,
  mergeEvents,
  newlyFailedTasks,
  reduceDraft,
  renderReportMarkdown,
  stageElapsedMs,
  stageProgress,
  statusChipClass,
  STATUS_LABELS,
  taskSummary,
  taskTitle,
  toMs
} from './orbitView.js';

test('report rendering: headings, lists, and paragraphs keep their structure', () => {
  const html = renderReportMarkdown('## Answer\nClaim one [1].\n\n## Findings\n1. First finding\n2. Second finding\n\n- bullet');
  assert.match(html, /<h3>Answer<\/h3>/, '## becomes the next heading level');
  assert.match(html, /<p>Claim one <sup class="orbit-cite">\[1\]<\/sup>\.<\/p>/, 'citation marker becomes a badge');
  assert.match(html, /<ol>\s*<li>First finding<\/li>\s*<li>Second finding<\/li>\s*<\/ol>/);
  assert.match(html, /<ul>\s*<li>bullet<\/li>\s*<\/ul>/);
});

test('report rendering: model-produced HTML never survives escaping', () => {
  const html = renderReportMarkdown('## Answer\n<script>alert(1)</script> and <img src=x onerror=alert(1)>');
  assert.ok(!/<script>/.test(html), 'raw script tags stay escaped');
  assert.ok(!/<img/.test(html), 'raw tags stay escaped');
  assert.match(html, /&lt;script&gt;/);
});

test('report rendering: verification markers become coloured badges, not plain italics', () => {
  const html = renderReportMarkdown('## Findings\nA partial fact [1] *(Partially supported)*\nAn unsupported fact [2] *(Not verified from available evidence)*');
  assert.match(html, /<span class="orbit-marker orbit-marker-partial">\(Partially supported\)<\/span>/);
  assert.match(html, /<span class="orbit-marker orbit-marker-not-verified">\(Not verified from available evidence\)<\/span>/);
  assert.ok(!/<em>\(Not verified/.test(html));
});

test('report rendering: the PARTIAL REPORT banner and the editor note get their own callouts', () => {
  const html = renderReportMarkdown('## Answer\n*PARTIAL REPORT — the model produced no acceptable draft.*\n\n## Findings\nNone.\n\n---\n_Editor note: 2 draft(s) were rejected (no citations)._');
  assert.match(html, /<p class="orbit-partial-banner">/);
  assert.match(html, /<p class="orbit-editor-note">/);
  assert.match(html, /<hr \/>/);
});

test('report rendering: a comparison table renders with a header row, body rows, and a scroll wrapper', () => {
  const html = renderReportMarkdown('## Findings\n| Free access | Limitations |\n| --- | --- |\n| Yes | Gaps below <20C [2] |');
  assert.match(html, /<div class="orbit-table-wrap"><table class="orbit-table"><thead><tr><th>Free access<\/th><th>Limitations<\/th><\/tr><\/thead><tbody>/);
  assert.match(html, /<td>Yes<\/td><td>Gaps below &lt;20C <sup class="orbit-cite">\[2\]<\/sup><\/td>/);
  assert.ok(!/---/.test(html), 'the separator row is not rendered as content');
  assert.match(html, /<\/tbody><\/table><\/div>/);
});

test('mergeEvents: a poll with only new events never drops the accumulated timeline', () => {
  const first = [{ id: 1, type: 'created' }, { id: 2, type: 'started' }];
  const merged1 = mergeEvents(first, [{ id: 3, type: 'searching' }]);
  assert.deepEqual(merged1.map((event) => event.id), [1, 2, 3]);
  // The next poll returns only ids 4-5 (server ?after= pagination); history stays.
  const merged2 = mergeEvents(merged1, [{ id: 4, type: 'writing' }, { id: 5, type: 'validating' }]);
  assert.deepEqual(merged2.map((event) => event.id), [1, 2, 3, 4, 5]);
  // Re-fetching the same events (detail reopened, after reset to 0) dedupes.
  const merged3 = mergeEvents(merged2, first);
  assert.deepEqual(merged3.map((event) => event.id), [1, 2, 3, 4, 5]);
});

test('mergeEvents: the timeline is capped at 200 entries, keeping the newest', () => {
  const old = Array.from({ length: 150 }, (_, index) => ({ id: index + 1 }));
  const incoming = Array.from({ length: 150 }, (_, index) => ({ id: 101 + index }));
  const merged = mergeEvents(old, incoming);
  assert.equal(merged.length, 200);
  assert.equal(merged[merged.length - 1].id, 250, 'the newest event survives');
  assert.equal(merged[0].id, 51, 'the oldest events are evicted');
});

test('every task status maps to a label and a chip class, unknown statuses degrade safely', () => {
  for (const status of ['planned', 'queued', 'running', 'completed', 'failed', 'cancelled']) {
    assert.ok(STATUS_LABELS[status], `missing label for ${status}`);
    assert.equal(statusChipClass(status), `orbit-chip orbit-chip-${status}`);
  }
  assert.equal(statusChipClass('weird/status'), 'orbit-chip orbit-chip-weirdstatus', 'unsafe characters are stripped');
  assert.equal(statusChipClass(null), 'orbit-chip orbit-chip-unknown');
});

test('every claim status maps to a chip label and explanation', () => {
  for (const status of ['supported', 'partial', 'not_verified', 'gap']) {
    assert.ok(CLAIM_META[status].label, `missing claim label for ${status}`);
    assert.ok(CLAIM_META[status].title, `missing claim title for ${status}`);
  }
  assert.equal(claimMeta('not_verified').label, 'Not verified');
  assert.equal(claimMeta('surprise').label, 'surprise', 'unknown statuses fall through unchanged');
});

// --- Shared notification integration (see ui/notifications.js) -------------

test('newlyFailedTasks reports each failed task exactly once across polls', () => {
  const announced = new Set();
  const tasks = [
    { id: 'a', status: 'running' },
    { id: 'b', status: 'failed' },
    { id: 'c', status: 'completed' }
  ];
  assert.deepEqual(newlyFailedTasks(tasks, announced), ['b'], 'only the failed task is announced');
  announced.add('b');
  assert.deepEqual(newlyFailedTasks(tasks, announced), [], 'the same failure is never announced twice');
  assert.deepEqual(newlyFailedTasks([], announced), [], 'an empty poll announces nothing');
  assert.deepEqual(newlyFailedTasks(undefined, announced), [], 'a missing list degrades safely');
});

test('newlyFailedTasks ignores tasks that are merely unfinished or already announced', () => {
  const announced = new Set(['old']);
  const tasks = [
    { id: 'planned', status: 'planned' },
    { id: 'queued', status: 'queued' },
    { id: 'running', status: 'running' },
    { id: 'cancelled', status: 'cancelled' },
    { id: 'old', status: 'failed' }
  ];
  assert.deepEqual(newlyFailedTasks(tasks, announced), [], 'only genuinely new failures qualify');
  assert.deepEqual(
    newlyFailedTasks([{ id: 'old', status: 'failed' }, { id: 'new', status: 'failed' }], announced),
    ['new']
  );
});

// --- Phase 3/5: durations and stages ---------------------------------------

test('the API sends epoch-millisecond timestamps, and every duration reads them', () => {
  // Regression: Date.parse(1797269330583) is NaN, which silently blanked
  // "took 1m 4s" and every stage duration in the live UI.
  const created = 1797269330583;
  const finished = 1797269442276;
  assert.equal(toMs(created), created, 'a numeric timestamp passes through unchanged');
  assert.equal(toMs(String(created)), created, 'a numeric string is read as a number, not a date');
  assert.ok(Number.isFinite(toMs('2026-12-14T22:28:50.583Z')), 'ISO strings still parse');
  assert.ok(Number.isNaN(toMs(undefined)), 'a missing timestamp stays NaN');
  assert.equal(formatDuration(created, finished), '1m 52s');
  assert.equal(formatDuration(finished, created), '', 'a reversed interval invents nothing');
  assert.equal(formatDuration(undefined, finished), '', 'a missing start invents nothing');
});

test('stage progress is derived from real events, in event order', () => {
  const events = [
    { id: 1, type: 'created', ts: 1000 },
    { id: 2, type: 'planning', ts: 2000 },
    { id: 3, type: 'searching', ts: 5000 },
    { id: 4, type: 'writing', ts: 9000 }
  ];
  const progress = stageProgress(events, 'running');
  assert.equal(progress.current, 4, 'the run is in "Preparing your answer"');
  assert.equal(progress.states[0], 'done');
  assert.equal(progress.states[4], 'active');
  assert.equal(progress.states[5], 'pending');
  assert.equal(progress.firstAt.get(2), 5000, 'stage start times come from the events themselves');

  // A failed run marks the stage it died in, and never the ones after it.
  const failed = stageProgress(events, 'failed');
  assert.equal(failed.states[4], 'failed');
  assert.equal(failed.states[5], 'pending');

  // Out-of-order or duplicate delivery cannot move a run backwards.
  const shuffled = stageProgress([events[3], events[0], events[2], events[1]], 'running');
  assert.equal(shuffled.current, 4);
});

test('the last stage is timed by the task finish time, never by a guess', () => {
  const events = [
    { id: 1, type: 'validating', ts: 10_000 },
    { id: 2, type: 'completed', ts: 40_000 }
  ];
  const progress = stageProgress(events, 'completed', 45_000);
  assert.equal(stageElapsedMs(progress, 5, 99_999), 35_000, 'the final stage ends at the recorded finish time');

  const noFinish = stageProgress(events, 'completed', null);
  assert.equal(stageElapsedMs(noFinish, 5, 99_999), null, 'without a finish time there is no duration to show');
});

test('the display title and summary never rewrite the stored goal', () => {
  const goal = 'please research the latest developments in grid-scale battery storage costs';
  assert.equal(taskTitle(goal).startsWith('please'), false, 'leading filler is dropped from the DISPLAY title only');
  assert.ok(taskTitle(goal).length <= 84, 'the title is clamped');
  assert.equal(taskSummary({ status: 'running', plan: { steps: ['Search the web'] } }), 'Search the web');
  assert.equal(taskSummary({ status: 'failed' }), 'Stopped before a report was produced');
  assert.equal(taskSummary({ status: 'completed', sources: [{}, {}] }).includes('2 sources'), true);
  assert.equal(taskSummary(null), '');
});

// --- Phase 10: live draft assembly (reduceDraft / draftPhase) ---------------

const chunk = (id, seq, text, extra = {}) => ({
  id,
  type: 'report_chunk',
  data: { attempt: 1, draft: 1, seq, text, ...extra }
});
const writing = (id, draft = 1, attempt = 1) => ({ id, type: 'writing', data: { attempt, draft } });
const validating = (id) => ({ id, type: 'validating', data: {} });

test('reduceDraft assembles chunks in seq order, drops duplicates, and survives a full refresh (Phase 10)', () => {
  const events = [
    writing(1),
    chunk(2, 1, '## Answer\n'),
    chunk(3, 2, 'Claim one [1]. '),
    chunk(4, 3, 'Claim two [2].')
  ];

  // Incremental assembly: batches arriving in order.
  let draft = null;
  draft = reduceDraft(draft, events.slice(0, 3));
  draft = reduceDraft(draft, events.slice(2)); // overlap: ids 3-4 re-delivered
  assert.equal(draft.text, '## Answer\nClaim one [1]. Claim two [2].', 'no duplicated text from re-delivery');
  assert.equal(draft.version, 1);
  assert.equal(draft.lastChunkId, 4);

  // Out-of-order arrival restores numeric order, never arrival order.
  const shuffled = reduceDraft(null, [events[0], events[3], events[1], events[2]]);
  assert.equal(shuffled.text, draft.text, 'order comes from seq, not from arrival accidents');

  // A refresh (?after=0 full reload) rebuilds EXACTLY the same text.
  const refreshed = reduceDraft(null, events);
  assert.equal(refreshed.text, draft.text, 'refresh loses nothing and adds nothing');
  assert.equal(draftKey(refreshed), draftKey(draft), 'the render key is identical, so no re-render churn');

  // A later poll with nothing new changes nothing.
  const unchanged = reduceDraft(draft, []);
  assert.equal(draftKey(unchanged), draftKey(draft));
});

test('reduceDraft resets cleanly on a new draft version and ignores stale chunks (Phase 10)', () => {
  // Draft 1 streamed and was rejected by validation.
  const v1 = reduceDraft(null, [
    writing(1, 1),
    chunk(2, 1, 'Rejected draft text [1].', { draft: 1 }),
    chunk(3, 2, ' More rejected text.', { draft: 1 })
  ]);
  assert.equal(v1.text, 'Rejected draft text [1]. More rejected text.');
  assert.equal(v1.version, 1);

  // Validation rejected it: writing(draft=2) must RESET, never append.
  const afterRevision = reduceDraft(v1, [writing(10, 2)]);
  assert.equal(afterRevision.text, '', 'the rejected draft is cleared, not appended to');
  assert.equal(afterRevision.version, 2);

  // The replacement streams as version 2.
  const v2 = reduceDraft(afterRevision, [chunk(11, 1, 'Rewritten answer [1].', { draft: 2 })]);
  assert.equal(v2.text, 'Rewritten answer [1].');
  assert.equal(v2.version, 2);

  // A stale version-1 chunk delivered AFTER the reset is ignored.
  const withStale = reduceDraft(v2, [chunk(12, 3, 'zombie text', { draft: 1 })]);
  assert.equal(withStale.text, 'Rewritten answer [1].', 'stale chunks never leak into the new draft');

  // A new ATTEMPT (worker crash re-run) resets the same way.
  const attempt2 = reduceDraft(v2, [writing(20, 1, 2)]);
  assert.equal(attempt2.text, '', 'a new attempt starts from a clean draft');
  assert.equal(attempt2.attempt, 2);

  // Chunks with no seq (malformed) are ignored rather than corrupting order.
  const malformed = reduceDraft(null, [chunk(1, undefined, 'bad'), chunk(2, 1, 'good')]);
  assert.equal(malformed.text, 'good');
});

test('draftPhase walks Drafting -> Verifying -> Completed and never invents Completed (Phase 10)', () => {
  const events = [writing(1), chunk(2, 1, 'Streaming answer [1].')];
  assert.equal(draftPhase({ status: 'running', events, draft: { text: 'Streaming answer [1].', lastChunkId: 2 } }), 'drafting');

  // Generation finished (no new chunks), validation running.
  const verifying = [writing(1), chunk(2, 1, 'Streaming answer [1].'), validating(3)];
  assert.equal(
    draftPhase({ status: 'running', events: verifying, draft: { text: 'Streaming answer [1].', lastChunkId: 2 } }),
    'verifying',
    'validation after the last chunk means Verifying, not Drafting'
  );

  // Completed comes ONLY from the server status — never from events.
  assert.equal(draftPhase({ status: 'completed', events, draft: { text: 'x', lastChunkId: 2 } }), 'completed');
  assert.notEqual(draftPhase({ status: 'running', events: [...events, validating(9)], draft: { text: 'x', lastChunkId: 2 } }), 'completed');

  // Before generation starts there is no phase at all.
  assert.equal(draftPhase({ status: 'running', events: [{ id: 1, type: 'planning' }], draft: null }), null);
});

test('draftPhase reports Revising after a rejected draft and Unverified when a run stops mid-draft (Phase 10)', () => {
  // Draft 1 rejected (validating), rewrite requested (writing #2) — but the
  // replacement has not produced a single chunk yet: that is Revising.
  const revising = [writing(1, 1), chunk(2, 1, 'Rejected [1].', { draft: 1 }), validating(3), writing(4, 2)];
  assert.equal(
    draftPhase({ status: 'running', events: revising, draft: { text: '', version: 2, lastChunkId: -1 } }),
    'revising'
  );

  // Once version-2 text arrives it is a Drafting draft again.
  const rewritten = [...revising, chunk(5, 1, 'New draft [1].', { draft: 2 })];
  assert.equal(
    draftPhase({ status: 'running', events: rewritten, draft: { text: 'New draft [1].', version: 2, lastChunkId: 5 } }),
    'drafting'
  );

  // The run died mid-draft: the text exists but was never verified.
  assert.equal(
    draftPhase({ status: 'failed', events: rewritten, draft: { text: 'New draft [1].', lastChunkId: 5 } }),
    'unverified',
    'a stopped run shows Unverified, never Completed'
  );
  assert.equal(
    draftPhase({ status: 'cancelled', events: rewritten, draft: { text: 'New draft [1].', lastChunkId: 5 } }),
    'unverified'
  );
  // ...and with no text at all there is nothing to label.
  assert.equal(draftPhase({ status: 'failed', events: [writing(1)], draft: null }), null);
});

// --- Phase 10: streaming Markdown / citation safety -------------------------

test('partial Markdown never breaks the rendered layout while text streams (Phase 10)', () => {
  // Every prefix of a realistic report must render without unbalanced tags.
  const full = '## Answer\n\nSome **bold claim** with `code` and _emphasis_.\n\n## Findings\n\n- one\n- two\n\n| A | B |\n|---|---|\n| 1 | 2 |\n\n---\n\nDone.';
  for (let cut = 1; cut <= full.length; cut += 7) {
    const html = renderReportMarkdown(full.slice(0, cut));
    const open = (html.match(/<(?!\/)(?!br|hr)[a-z][a-z0-9]*/g) || []).length;
    const close = (html.match(/<\/[a-z]/g) || []).length;
    assert.ok(open >= close, `prefix of ${cut} chars left unclosed tags: ${html.slice(-80)}`);
    assert.ok(!/<a href="[^"]*$/.test(html), 'an unfinished link is never emitted as a broken anchor');
  }
});

test('incomplete citations and links never become wrong links mid-stream (Phase 10)', () => {
  // A citation cut mid-marker stays literal text — it is not a badge yet.
  assert.ok(!renderReportMarkdown('Claim [1').includes('orbit-cite'), 'half a citation is not a citation');
  assert.ok(!renderReportMarkdown('Claim [12').includes('orbit-cite'));
  // The complete marker is a badge.
  assert.ok(renderReportMarkdown('Claim [12]').includes('orbit-cite'));

  // A Markdown link cut mid-URL is plain text, never a clickable anchor.
  const halfLink = renderReportMarkdown('See [the study](https://example.com/heat');
  assert.ok(!halfLink.includes('<a href'), 'an incomplete link is never clickable');
  assert.ok(halfLink.includes('https://example.com/heat'), 'the received text itself is preserved');

  // A complete, evidence-derived link still renders.
  assert.ok(renderReportMarkdown('[the study](https://example.com/heat-pumps)').includes('<a href="https://example.com/heat-pumps"'));
});

test('Unicode text survives chunk assembly and rendering byte-for-byte (Phase 10)', () => {
  const pieces = ['## Answer\n', 'Café — naïve résumé ', '“quoted” ', 'emoji 🌡️ ', '中文测试 ', '[1].'];
  const events = pieces.map((text, index) => chunk(index + 1, index + 1, text));
  const draft = reduceDraft(null, events);
  assert.equal(draft.text, pieces.join(''), 'assembly is a byte-for-byte join');
  const html = renderReportMarkdown(draft.text);
  for (const token of ['Café', 'naïve', '“quoted”', '🌡️', '中文测试']) {
    assert.ok(html.includes(token), `${token} must survive escaping and rendering`);
  }
  assert.ok(html.includes('orbit-cite'), 'the citation badge still applies to Unicode text');
});
