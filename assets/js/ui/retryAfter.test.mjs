// assets/js/ui/retryAfter.test.mjs — the provider-requested wait, end to
// end on the presentation side:
//
//   * planNotification appends "Try again in ~Ns." ONLY when the server
//     relayed a numeric retryAfter AND the failure is retryable — a used-up
//     daily quota must never promise a seconds-scale wait;
//   * the value is used as a number, never parsed out of message text;
//   * without retryAfter the copy is byte-identical to before (existing
//     notification tests pin that separately).

import test from 'node:test';
import assert from 'node:assert/strict';

import { CATEGORY, INTENT, planNotification } from './notifications.js';

test('a retryable rate limit shows the provider-requested wait', () => {
  const plan = planNotification({
    intent: INTENT.ERROR,
    code: 'GROQ_RATE_LIMITED',
    status: 429,
    context: 'ai-groq',
    retryAfter: 16
  });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.retryable, true, 'minute limits stay retryable');
  assert.match(plan.model.message, /Try again in ~16s\.$/, 'the exact wait is shown');
});

test('the wait is ceiled and junk values are ignored', () => {
  const fractional = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_RATE_LIMITED', status: 429, context: 'ai-gemini', retryAfter: 4.1 });
  assert.match(fractional.model.message, /~5s\.$/, 'never under-wait');

  for (const junk of [undefined, null, 0, -5, 'soon', Number.NaN, Number.POSITIVE_INFINITY]) {
    const plan = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_RATE_LIMITED', status: 429, context: 'ai-gemini', retryAfter: junk });
    assert.equal(/Try again in ~/.test(plan.model.message), false, `junk retryAfter ${String(junk)} adds no wait`);
  }
});

test('non-retryable failures never promise a seconds-scale wait', () => {
  // Daily quota: the copy says "resets later today" — appending "try again
  // in ~3600s" would contradict it.
  const daily = planNotification({ intent: INTENT.ERROR, code: 'GROQ_DAILY_QUOTA_EXHAUSTED', status: 429, context: 'ai-groq', retryAfter: 3600 });
  assert.equal(daily.model.retryable, false);
  assert.equal(/Try again in ~/.test(daily.model.message), false);
  assert.match(daily.model.message, /resets later today/);

  const tooLarge = planNotification({ intent: INTENT.ERROR, code: 'GROQ_REQUEST_TOO_LARGE', status: 413, context: 'ai-groq', retryAfter: 60 });
  assert.equal(tooLarge.model.retryable, false);
  assert.equal(/Try again in ~/.test(tooLarge.model.message), false);
  assert.match(tooLarge.model.message, /Shorten the conversation/);
});

test('the new Groq codes categorize and copy correctly', () => {
  const cases = [
    ['GROQ_DAILY_QUOTA_EXHAUSTED', CATEGORY.RATE_LIMIT, false, /resets later today/],
    ['GROQ_REQUEST_TOO_LARGE', CATEGORY.VALIDATION, false, /too large/],
    ['GROQ_BILLING_REQUIRED', CATEGORY.PAYMENT, false, /current plan/]
  ];
  for (const [code, category, retryable, copy] of cases) {
    const plan = planNotification({ intent: INTENT.ERROR, code, status: code === 'GROQ_REQUEST_TOO_LARGE' ? 413 : 429, context: 'ai-groq' });
    assert.equal(plan.model.category, category, `${code} category`);
    assert.equal(plan.model.retryable, retryable, `${code} retryable`);
    assert.match(plan.model.message, copy, `${code} copy`);
  }
});

test('without retryAfter the copy is unchanged from the pre-wait wording', () => {
  const plan = planNotification({ intent: INTENT.ERROR, code: 'GROQ_RATE_LIMITED', status: 429, context: 'ai-groq' });
  assert.equal(plan.model.message, 'Groq is limiting requests right now. Wait a moment, then try again.');
});
