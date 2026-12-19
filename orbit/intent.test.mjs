// Orbit Agents — intent assessment tests (Phase 4).
//
// These encode the five behaviour classes from the spec plus the negative
// cases that made the old length-only gate dangerous: greetings must NOT
// become research tasks, "research" inside an explanation must NOT become a
// research task, and the goals the existing router fixtures use must STILL
// create tasks (otherwise router.test.mjs breaks).

import test from 'node:test';
import assert from 'node:assert/strict';

import { assessIntent, isResearchIntent, INTENT, DIRECT_ANSWER_SYSTEM_PROMPT } from './intent.mjs';

const kindOf = (goal) => assessIntent(goal).kind;
const research = (goal) => isResearchIntent(assessIntent(goal));

test('A. simple conversation: greetings, thanks and wellbeing exchanges', () => {
  const greetings = [
    'Hi',
    'Hi.',
    'Hello there',
    'Hey!',
    'Good morning',
    'Good evening everyone',
    'Thank you',
    'Thanks a lot',
    'Bye',
    'Welcome',
    'Hi, how are you?',
    "How's it going?",
    "What's up?",
    'How have you been?'
  ];
  for (const goal of greetings) {
    assert.equal(kindOf(goal), INTENT.CONVERSATION, `"${goal}" should be conversation`);
    assert.equal(research(goal), false, `"${goal}" must not research`);
  }
});

test('A. a social word does not make a world question conversational', () => {
  assert.notEqual(kindOf('What happened this morning?'), INTENT.CONVERSATION);
  assert.notEqual(kindOf('Thanks, compare these engines with sources'), INTENT.CONVERSATION);
  assert.notEqual(kindOf('Hey, what is the boiling point of water?'), INTENT.CONVERSATION);
});

test('B. simple factual questions answer directly, without research', () => {
  const factual = [
    'What is photosynthesis?',
    "What is Newton's second law?",
    'Who discovered penicillin?',
    'How many planets are in the solar system?',
    'Define entropy in one sentence',
    'What does HTTP stand for?'
  ];
  for (const goal of factual) {
    assert.equal(kindOf(goal), INTENT.FACTUAL, `"${goal}" should be factual`);
    assert.equal(research(goal), false, `"${goal}" must not research`);
  }
});

test('C. educational / conceptual questions explain directly, without research', () => {
  const conceptual = [
    'Explain why objects fall at the same acceleration in a vacuum.',
    'Help me understand general relativity intuitively.',
    'Why do we see lightning before thunder?',
    'How does a heat pump work?',
    'Explain the research methodology',
    'What is the intuition behind eigenvalues?'
  ];
  for (const goal of conceptual) {
    assert.equal(kindOf(goal), INTENT.CONCEPTUAL, `"${goal}" should be conceptual`);
    assert.equal(research(goal), false, `"${goal}" must not research`);
  }
});

test('D. current-information questions are flagged for research', () => {
  const current = [
    'What are the latest developments in AI?',
    'What is the current state of solid-state batteries?',
    'Recent news about the James Webb telescope',
    'What happened in the news today?'
  ];
  for (const goal of current) {
    assert.equal(kindOf(goal), INTENT.CURRENT, `"${goal}" should be current`);
    assert.equal(research(goal), true, `"${goal}" should research`);
  }
});

test('E. complex research and investigations are flagged for research', () => {
  const researchGoals = [
    'Compare competing scientific theories using credible sources.',
    'Investigate a technical subject across multiple independent sources.',
    'Research the history of the printing press',
    'Do deep research on ocean thermal energy conversion',
    'Survey the literature on transformer attention mechanisms',
    'Compare the leading approaches to reusable launch vehicles with sources',
    'A perfectly valid research goal',
    'How do orbit agents schedule research?'
  ];
  for (const goal of researchGoals) {
    assert.equal(kindOf(goal), INTENT.RESEARCH, `"${goal}" should be research`);
    assert.equal(research(goal), true, `"${goal}" should research`);
  }
});

test('explicit research request wins even when the topic looks trivial', () => {
  const intent = assessIntent('Research the colour of the sky for me');
  assert.equal(intent.kind, INTENT.RESEARCH);
  assert.equal(intent.needsResearch, true);
});

test('the assessment is structural, not a lookup of example phrases', () => {
  // None of these appear in any spec example, yet they classify correctly.
  assert.equal(kindOf('cheers, bye!'), INTENT.CONVERSATION);
  assert.equal(kindOf('Appreciate it'), INTENT.CONVERSATION);
  assert.equal(kindOf('What does PCR stand for?'), INTENT.FACTUAL);
  assert.equal(kindOf('Walk me through how consensus algorithms reach agreement'), INTENT.CONCEPTUAL);
  assert.equal(kindOf('Gather independent sources on grid-scale storage and cite them'), INTENT.RESEARCH);
  assert.equal(kindOf('What is the newest phone from that brand?'), INTENT.CURRENT);
});

test('ambiguous short input takes the least intrusive path (no research)', () => {
  const intent = assessIntent('orbital mechanics');
  assert.equal(intent.needsResearch, false);
  assert.equal(intent.confidence, 'low');
  assert.ok(intent.reason.length > 0, 'the reason is reported honestly');
});

test('a comparison without an evidence request stays answerable directly', () => {
  assert.equal(research('Compare mitosis and meiosis for me'), false);
  // ...but a comparison that is clearly multi-part across sources does research.
  assert.equal(research('Compare the leading approaches to nuclear fusion and fission across independent sources'), true);
});

test('a produced deliverable is a task, not a one-line answer', () => {
  const deliverables = [
    'Summarise the local test corpus.',
    'Summarize the main findings so far',
    'Write a report on grid-scale battery storage',
    'Give me a summary of the last decade of fusion results',
    'Draft an overview of the state of play',
    'Compile a brief on urban heat islands'
  ];
  for (const goal of deliverables) {
    assert.equal(kindOf(goal), INTENT.RESEARCH, `"${goal}" should be research`);
    assert.equal(research(goal), true, `"${goal}" should research`);
  }
  // A deliverable request is a task signal: it can no longer be waved away as
  // a short social message.
  assert.notEqual(kindOf('thanks, summarise this for me'), INTENT.CONVERSATION);
});

test('a deliverable request never overrides a plain question', () => {
  // The knowledge-answer override runs first, so a definition stays direct
  // even when it mentions the artefact by name.
  assert.equal(research('What is a summary?'), false);
  assert.equal(kindOf('Define entropy in one sentence'), INTENT.FACTUAL);
});

test('isResearchIntent and the direct-answer prompt contract', () => {
  assert.equal(isResearchIntent(null), false);
  assert.equal(isResearchIntent({ kind: INTENT.CONVERSATION }), false);
  assert.equal(isResearchIntent({ kind: INTENT.RESEARCH }), true);
  assert.equal(isResearchIntent({ kind: INTENT.CURRENT }), true);

  assert.match(DIRECT_ANSWER_SYSTEM_PROMPT, /NOT needing web research/);
  assert.match(DIRECT_ANSWER_SYSTEM_PROMPT, /Do NOT append a source list/);
  assert.match(DIRECT_ANSWER_SYSTEM_PROMPT, /Never claim you looked something up/);
});

test('the result always carries the fields the router reports', () => {
  const intent = assessIntent('Hi, how are you?');
  assert.equal(typeof intent.kind, 'string');
  assert.equal(typeof intent.needsResearch, 'boolean');
  assert.equal(typeof intent.confidence, 'string');
  assert.equal(typeof intent.reason, 'string');
  assert.equal(typeof intent.wordCount, 'number');
  assert.ok(Array.isArray(intent.signals));
  // Empty / malformed input must not throw.
  for (const bad of ['', null, undefined, '   ', 42, {}]) {
    const result = assessIntent(bad);
    assert.equal(typeof result.kind, 'string');
  }
});
