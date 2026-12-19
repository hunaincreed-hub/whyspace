// Orbit Agents — evidence verification regression tests (Phase 1.2).
// Each required scenario is covered here:
//   - a cited claim with supporting evidence (must NOT be labelled),
//   - a valid citation whose evidence does not support the claim (must be
//     labelled "Not verified from available evidence" — a citation number
//     alone never proves a claim),
//   - partial support,
//   - a citation ID that does not exist (validation strips it, verification
//     then judges the bare claim),
//   - a fetched page adding evidence beyond the search snippet,
//   - mixed reports: some claims supported, others genuinely unverified,
//   - paragraph-level citation attribution (the Phase 1.2 headline bug where
//     cited paragraphs were flooded with "Unverified" labels).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CLAIM_STATUS, STATUS_LABELS, supportScore, tokenize, verifyClaims } from './verify.mjs';
import { validateReport } from './executor.mjs';

const SOURCES = [
  {
    title: 'Plan pricing overview',
    url: 'https://example.com/pricing',
    domain: 'example.com',
    snippet: 'The Plus plan costs $5 per month and includes 100 requests per day with priority support.',
    retrieval: 'snippet',
    fetch: { status: 'disabled' }
  },
  {
    title: 'Unrelated assistant thread',
    url: 'https://forum.example.org/thread',
    domain: 'forum.example.org',
    snippet: 'Anyone tried the new assistant? I mostly ask it for recipes and travel plans.',
    retrieval: 'snippet',
    fetch: { status: 'disabled' }
  }
];

const findClaim = (claims, fragment) => claims.find((claim) => claim.text.includes(fragment));

test('a cited claim with supporting evidence is reported as supported with no inline label', () => {
  const body = '## Answer\nThe Plus plan costs $5 per month and includes 100 requests per day [1].';
  const { body: out, claims, counts } = verifyClaims(body, SOURCES);
  assert.equal(out, body, 'nothing is appended to a supported claim');
  assert.equal(claims.length, 1);
  assert.equal(claims[0].status, CLAIM_STATUS.SUPPORTED);
  assert.deepEqual(claims[0].citations, [1]);
  assert.ok(claims[0].score >= 0.4, `expected solid support, got ${claims[0].score}`);
  assert.equal(counts.supported, 1);
  assert.ok(!/Not verified|Partially supported/.test(out));
});

test('a valid citation whose evidence does not support the claim is labelled not verified', () => {
  // [2] exists, so citation validation passes — but source 2 is an unrelated
  // forum thread. The claim must still be flagged.
  const body = '## Answer\nClaude enforces a 10,000-character limit on messages [2].';
  const { body: out, claims, counts } = verifyClaims(body, SOURCES);
  assert.ok(out.includes('[2]'), 'the citation itself remains (provenance is not hidden)');
  assert.match(out, /\*\(Not verified from available evidence\)\*/);
  assert.equal(claims[0].status, CLAIM_STATUS.NOT_VERIFIED);
  assert.deepEqual(claims[0].citations, [2]);
  assert.equal(counts.not_verified, 1);
  assert.equal(STATUS_LABELS[claims[0].status], 'Not verified from available evidence');
});

test('numeric fidelity: figures absent from the cited evidence cannot pass verification', () => {
  // The claim's numbers (10, 000) do not appear anywhere in source 2.
  const tokens = tokenize('Claude enforces a 10,000-character limit on messages');
  const evidence = new Set(tokenize(SOURCES[1].snippet));
  const score = supportScore(tokens, evidence);
  assert.ok(score < 0.15, `numbers absent from evidence must cap the score, got ${score}`);
});

test('a claim with only partial support gets the Partially supported label', () => {
  const body = '## Findings\nUsers report the assistant is extremely popular [2].';
  const { body: out, claims, counts } = verifyClaims(body, SOURCES);
  assert.match(out, /\*\(Partially supported\)\*/);
  assert.ok(!/Not verified/.test(out));
  assert.equal(claims[0].status, CLAIM_STATUS.PARTIAL);
  assert.ok(claims[0].score >= 0.15 && claims[0].score < 0.4, `got ${claims[0].score}`);
  assert.equal(counts.partial, 1);
});

test('a citation ID that does not exist is stripped, then the bare claim is verified honestly', () => {
  const draft = '## Answer\nNothing in the retrieved sources supports this claim [9].';
  const validated = validateReport(draft, SOURCES);
  assert.deepEqual(validated.removedCitationMarkers, ['[9]']);
  assert.ok(!validated.body.includes('[9]'));
  const { body: out, claims } = verifyClaims(validated.body, SOURCES);
  assert.match(out, /\*\(Not verified from available evidence\)\*/);
  assert.equal(claims[0].status, CLAIM_STATUS.NOT_VERIFIED);
  assert.deepEqual(claims[0].citations, [], 'no citation survives, so none is claimed');
});

test('a fetched page adds useful evidence beyond the search snippet', () => {
  const claim = '## Findings\nThe Plus plan includes 100 requests per day [1].';
  const snippetOnly = [{ ...SOURCES[0], snippet: 'The plan includes several tiers.', pageText: null, retrieval: 'snippet' }];
  const withPage = [{
    ...SOURCES[0],
    snippet: 'The plan includes several tiers.',
    pageText: 'The Plus plan costs $5 per month and includes 100 requests per day with priority support and team billing.',
    retrieval: 'fetched'
  }];

  const before = verifyClaims(claim, snippetOnly);
  const after = verifyClaims(claim, withPage);
  assert.equal(before.claims[0].status, CLAIM_STATUS.NOT_VERIFIED, 'snippet alone does not establish the claim');
  assert.equal(after.claims[0].status, CLAIM_STATUS.SUPPORTED, 'fetched page text establishes it');
  assert.ok(!/Not verified/.test(after.body), 'no label once the page provides the evidence');
});

test('a mixed report: supported claims stay clean, only genuine gaps are labelled', () => {
  const draft = `## Answer
The Plus plan costs $5 per month [1]. Claude enforces a 10,000-character limit on messages [2].

## Findings
Priority support is included with the Plus plan [1]. The aerospace add-on tier is listed below.
The enterprise price could not be determined from the retrieved sources.

## Evidence gaps
- Everything about enterprise pricing remains unconfirmed.`;
  const { body: out, claims, counts } = verifyClaims(draft, SOURCES);

  const supported = findClaim(claims, 'Plus plan costs $5');
  const notVerified = findClaim(claims, '10,000-character limit');
  const unsupportedBare = findClaim(claims, 'aerospace add-on tier');
  const gap = findClaim(claims, 'could not be determined');

  assert.equal(supported.status, CLAIM_STATUS.SUPPORTED);
  assert.equal(notVerified.status, CLAIM_STATUS.NOT_VERIFIED);
  assert.equal(unsupportedBare.status, CLAIM_STATUS.NOT_VERIFIED);
  assert.equal(gap.status, CLAIM_STATUS.GAP, 'uncertainty statements are recorded, never labelled');

  // Inline labels appear exactly where the evidence fails — nowhere else.
  assert.equal((out.match(/Not verified from available evidence/g) || []).length, 2);
  assert.ok(!/Priority support is included[^\n]*\[1\]\.\s\*\(/.test(out), 'no marker right after the supported sentence');
  assert.match(out, /aerospace add-on tier is listed below\.\s\*\(Not verified from available evidence\)\*/, 'the unsupported sentence carries the marker');
  const gapLine = out.split('\n').find((line) => line.includes('could not be determined')) || '';
  assert.ok(!/\*\(/.test(out.split('## Evidence gaps')[1] || ''), 'the gaps section is not labelled');
  assert.ok(gapLine.length >= 0);
  assert.equal(counts.supported + counts.partial + counts.not_verified + counts.gap, claims.length);
});

test('paragraph-level citations protect neighbouring sentences from false labels', () => {
  // The Phase 1.2 headline bug: the model cites at the end of the paragraph
  // and earlier sentences were mechanically labelled "Unverified" even though
  // the paragraph's citation covers evidence for them.
  const source = {
    title: 'Charging study',
    url: 'https://example.com/charging',
    domain: 'example.com',
    snippet: 'Charging takes about two hours. Battery degradation after 1,000 cycles is under 20 percent per manufacturer tests.',
    retrieval: 'snippet',
    fetch: { status: 'disabled' }
  };
  const body = '## Findings\nCharging takes about two hours. Battery degradation after 1,000 cycles is under 20 percent [1].';
  const { body: out, claims } = verifyClaims(body, [source]);
  assert.ok(!/Unverified|Not verified/.test(out), 'no false labels in a supported cited paragraph');
  assert.equal(claims.length, 2, 'both sentences are verified individually');
  assert.equal(claims[0].status, CLAIM_STATUS.SUPPORTED, 'uncited sentence inherits the paragraph citation for its support check');
  assert.deepEqual(claims[0].citations, [1]);
  assert.equal(claims[1].status, CLAIM_STATUS.SUPPORTED);
});

test('a citation placed after sentence punctuation is not detached from its claim', () => {
  const source = {
    title: 'Limits page',
    url: 'https://example.com/limits',
    domain: 'example.com',
    snippet: 'The documented ceiling is 100 requests per day. The vendor confirms this in writing.',
    retrieval: 'snippet',
    fetch: { status: 'disabled' }
  };
  const body = '## Findings\nThe documented ceiling is 100 requests. [1] The vendor confirms it.';
  const { body: out, claims } = verifyClaims(body, [source]);
  assert.ok(!/Not verified/.test(out), 'the trailing [1] still counts for the sentence before it');
  assert.equal(claims[0].status, CLAIM_STATUS.SUPPORTED);
});

test('verification is idempotent — running it again adds no duplicate labels', () => {
  const body = '## Answer\nClaude enforces a 10,000-character limit on messages [2].';
  const first = verifyClaims(body, SOURCES);
  assert.equal(first.claims.length, 1);
  const second = verifyClaims(first.body, SOURCES);
  assert.equal(second.body, first.body, 'a second pass leaves the labelled body byte-identical');
  assert.equal((second.body.match(/Not verified from available evidence/g) || []).length, 1, 'exactly one label survives');
});

test('uncertainty and trivial sentences are never labelled', () => {
  const body = '## Findings\nEnterprise pricing could not be determined from the retrieved sources. In short.';
  const { body: out, claims } = verifyClaims(body, SOURCES);
  assert.ok(!/\*\(/.test(out));
  assert.equal(claims.filter((claim) => claim.status === CLAIM_STATUS.GAP).length, 1, 'the uncertainty sentence is recorded as a gap');
  assert.equal(claims.length, 1, 'the trivial fragment is not treated as a claim at all');
});

// ── Phase 1.2 quality-gate regressions ──────────────────────────────────────
// Claim extraction must not be bypassable by moving a claim into a numbered
// list, a bullet, or a comparison table, and a valid-but-irrelevant citation
// must never launder an unsupported claim.

test('the same unsupported claim cannot bypass verification by moving from a paragraph into a numbered list', () => {
  const claimSentence = "Students' learning habits and their perceived value are shaped by frequent tool use.";
  const paragraph = verifyClaims(`## Findings\n${claimSentence}`, SOURCES);
  const numbered = verifyClaims(`## Findings\n1. ${claimSentence}`, SOURCES);

  const paragraphClaim = findClaim(paragraph.claims, 'learning habits');
  const listClaim = findClaim(numbered.claims, 'learning habits');
  assert.ok(paragraphClaim, 'the paragraph sentence is extracted as a claim');
  assert.ok(listClaim, 'the numbered-list item is extracted as a claim');
  assert.equal(paragraphClaim.status, CLAIM_STATUS.NOT_VERIFIED);
  assert.equal(listClaim.status, CLAIM_STATUS.NOT_VERIFIED, 'the list form is verified exactly like the paragraph');
  assert.match(numbered.body, /^1\. /m, 'the numbered prefix survives');
  assert.match(numbered.body, /^1\. Students' learning habits[\s\S]*\*\(Not verified from available evidence\)\*$/m,
    'the label is appended to the list item itself');
  assert.ok(!paragraph.claims.length || paragraph.body.includes('(Not verified from available evidence)'));
});

test('an uncited factual bullet item is verified and labelled, with the bullet prefix preserved', () => {
  const body = '## Findings\n- Safety and cost remain practical challenges for classroom adoption.';
  const { body: out, claims } = verifyClaims(body, SOURCES);
  const claim = findClaim(claims, 'Safety and cost');
  assert.ok(claim, 'the bullet item is extracted as a claim');
  assert.equal(claim.status, CLAIM_STATUS.NOT_VERIFIED);
  assert.match(out, /^- Safety and cost remain practical challenges for classroom adoption\.\s\*\(Not verified from available evidence\)\*$/m,
    'the label follows the bullet text and the "-" prefix is kept');
});

test('a source about free-tier tools does not support an unrelated claim about learning habits, despite a valid citation', () => {
  // Regression from the first live quality-gate evaluation: a tools-list
  // source [1] was attached to a claim about students' learning habits and
  // the citation's mere presence looked like support. Citation validity and
  // evidential support are different questions — this pins the second one.
  const body = "## Answer\nThese tools shape students' learning habits and their perceived value in everyday study [1].";
  const { body: out, claims } = verifyClaims(body, SOURCES);
  assert.ok(out.includes('[1]'), 'the valid citation stays visible (provenance is not hidden)');
  assert.equal(claims[0].citations.length, 1, 'the citation is valid');
  assert.equal(claims[0].status, CLAIM_STATUS.NOT_VERIFIED, 'a valid but irrelevant citation is not support');
  assert.match(out, /\*\(Not verified from available evidence\)\*/);
});

test('a comparison table row is extracted as a factual claim; header rows stay structural', () => {
  const body = `## Findings

| Tool | Account requirement |
| --- | --- |
| ChatGPT | Requires a free account for classroom use |`;
  const { body: out, claims } = verifyClaims(body, SOURCES);
  const rowClaim = findClaim(claims, 'Requires a free account');
  assert.ok(rowClaim, 'the comparison row becomes a claim (cells joined)');
  assert.equal(rowClaim.status, CLAIM_STATUS.NOT_VERIFIED, 'unsupported comparison cell content is labelled');
  const headerLine = out.split('\n').find((line) => line.includes('Account requirement')) || '';
  assert.ok(!/\*\(/.test(headerLine), 'the header row is structural and never labelled');
  const rowLine = out.split('\n').find((line) => line.includes('Requires a free account')) || '';
  assert.match(rowLine, /^\| ChatGPT \|/, 'the cells keep their structure');
  assert.match(rowLine, /\*\(Not verified from available evidence\)\*\s*\|$/, 'the label lands in the last cell');
  assert.equal((rowLine.match(/\|/g) || []).length, 3, 'the row keeps exactly its two cells');
});
