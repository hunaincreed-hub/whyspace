// Orbit Agents — planner tests: subquestion decomposition and fallback plan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFallbackPlan, proposePlan } from './planner.mjs';

const goal = 'How do heat pumps perform in cold climates?';

test('the fallback plan carries explicit subquestions tied to its queries', () => {
  const plan = buildFallbackPlan(goal);
  assert.equal(plan.source, 'fallback');
  assert.ok(plan.subquestions.length >= 1);
  for (const entry of plan.subquestions) {
    assert.ok(entry.question.length >= 3);
    for (const query of entry.queries) assert.ok(plan.queries.includes(query), 'subquestion queries also appear in the top-level list');
  }
});

test('model plans keep valid subquestions and drop queries outside the top-level set', async () => {
  const generate = async () => ({
    text: JSON.stringify({
      queries: ['cold climate heat pump efficiency', 'frost cycle defrost research'],
      steps: ['Search', 'Write report'],
      subquestions: [
        { question: 'What efficiency is measured in cold climates?', queries: ['cold climate heat pump efficiency'] },
        { question: 'How do frost cycles affect output?', queries: ['frost cycle defrost research'] },
        { question: 'Not covered', queries: ['a query that was never planned'] },
        { question: '', queries: ['cold climate heat pump efficiency'] }
      ]
    })
  });
  const { ok, plan } = await proposePlan({ goal, generate });
  assert.equal(ok, true);
  assert.equal(plan.source, 'model');
  assert.equal(plan.subquestions.length, 2, 'entries without a real question or without planned queries are dropped');
  assert.equal(plan.subquestions[0].queries[0], 'cold climate heat pump efficiency');
});

test('model plans without subquestions derive one bucket per query', async () => {
  const generate = async () => ({ text: JSON.stringify({ queries: ['q one'], steps: ['s'] }) });
  const { plan } = await proposePlan({ goal, generate });
  assert.deepEqual(plan.subquestions, [{ question: 'q one', queries: ['q one'] }]);
});

test('an unusable model plan falls back to the deterministic plan with subquestions', async () => {
  const generate = async () => ({ text: 'not json at all' });
  const { plan } = await proposePlan({ goal, generate });
  assert.equal(plan.source, 'fallback');
  assert.ok(plan.subquestions.length >= 1);
});

test('the fallback plan says WHY it stood in, without leaking the raw error', async () => {
  // Unparseable output and a provider failure are different situations and
  // must not both claim the model was simply "unavailable".
  const unreadable = await proposePlan({ goal, generate: async () => ({ text: 'no json here' }) });
  assert.match(unreadable.plan.notes, /not a usable plan/);

  const failed = await proposePlan({
    goal,
    generate: async () => { const error = new Error('request header x-api-key sk-secret-value'); error.status = 502; throw error; }
  });
  assert.match(failed.plan.notes, /HTTP 502/);
  assert.doesNotMatch(failed.plan.notes, /sk-secret-value|x-api-key|request header/i, 'the raw error message never reaches the user');

  const unreachable = await proposePlan({
    goal,
    generate: async () => { throw new TypeError('fetch failed'); }
  });
  assert.match(unreachable.plan.notes, /could not be reached/);
  assert.doesNotMatch(unreachable.plan.notes, /fetch failed/);
});
