// Shared notification system — classification, privacy, and interaction tests.
// These pin the product rules:
//   1. significant errors open the shared dialog,
//   2. the developer-access error uses the approved title and safe copy,
//   3. ordinary conversation content never opens a dialog, even with
//      error-related words in it,
//   4. progress/loading states never open dialogs,
//   5. successes are non-blocking,
//   6. recoverable validation stays inline,
//   7. one failure produces one dialog (dedupe keys + single-dialog rule),
//   8. retry actions exist only where retry is genuinely supported,
//   9. dismissal/Escape/focus behavior follows the declared contract,
//   11. existing suites keep passing (full `npm test` run).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CATEGORY,
  INTENT,
  categorize,
  classifyStatus,
  describeError,
  dialogActions,
  dialogBehavior,
  notificationContextFor,
  notifyError,
  planNotification,
  redactDetails,
  shouldOpenDialog
} from './notifications.js';

// --- 1 + 2: significant errors and the developer-access dialog --------------

test('a developer-only resource failure opens the dialog with the approved title and safe explanation', () => {
  const plan = planNotification({
    intent: INTENT.ERROR,
    category: categorize({ status: 403 }),
    context: 'orbit',
    serverMessage: 'Developer access is required for this resource.'
  });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.title, 'Developer access required');
  assert.equal(
    plan.model.message,
    'This resource is available only to authorized developers. You can continue using the features available to your account.'
  );
  assert.equal(plan.model.retryable, false, 'permission failures cannot be retried by the user');
});

test('authorization failures never echo backend text, even when a caller marks it usable', () => {
  const model = describeError(CATEGORY.AUTHORIZATION, {
    context: 'orbit',
    serverMessage: 'isDeveloper() rejected at auth.mjs:219\n    at requireDeveloper (server/auth.mjs:310:5)',
    serverMessageUsable: true
  });
  assert.equal(model.message,
    'This resource is available only to authorized developers. You can continue using the features available to your account.');
  assert.ok(!model.message.includes('auth.mjs'), 'no internal paths or stack frames survive');
});

test('blocking categories plan as dialogs; recoverable ones stay inline', () => {
  for (const category of [CATEGORY.AUTHORIZATION, CATEGORY.CONNECTION, CATEGORY.SERVER, CATEGORY.RATE_LIMIT, CATEGORY.TIMEOUT, CATEGORY.MODEL, CATEGORY.NOT_FOUND, CATEGORY.UNKNOWN]) {
    assert.equal(planNotification({ intent: INTENT.ERROR, category }).display, 'dialog', `${category} should interrupt`);
  }
  for (const category of [CATEGORY.VALIDATION, CATEGORY.CONFLICT, CATEGORY.DEGRADED]) {
    assert.equal(planNotification({ intent: INTENT.ERROR, category }).display, 'inline', `${category} should stay inline`);
  }
  for (const category of [CATEGORY.ABORTED, CATEGORY.NONE]) {
    assert.equal(planNotification({ intent: INTENT.ERROR, category }).display, 'none', `${category} should stay silent`);
  }
});

// --- 3: conversation content is never an error -----------------------------

test('ordinary AI content never opens a dialog, even when it contains error-related words', () => {
  const plan = planNotification({
    intent: INTENT.CONTENT,
    message: 'The error was resolved. Warning: the failed test now passes — no errors remain.'
  });
  assert.equal(plan.display, 'none');

  // A flow-control guard result (no unanswered message to retry) is not a
  // significant failure even though it is phrased around an "error" result.
  const guard = planNotification({
    intent: INTENT.ERROR,
    category: CATEGORY.NONE,
    serverMessage: 'There is no unanswered message to retry.'
  });
  assert.equal(guard.display, 'none');
});

test('classification comes from provenance, never from message wording', () => {
  assert.equal(categorize({ message: 'everything failed: error error warning' }), CATEGORY.UNKNOWN);
  assert.equal(categorize({ status: 403 }), CATEGORY.AUTHORIZATION);
  assert.equal(categorize({ status: 401 }), CATEGORY.AUTHORIZATION);
  assert.equal(categorize({ status: 500 }), CATEGORY.SERVER);
  assert.equal(categorize({ status: 400 }), CATEGORY.VALIDATION);
  assert.equal(categorize({ kind: 'network' }), CATEGORY.CONNECTION);
  assert.equal(categorize({ status: 499 }), CATEGORY.ABORTED, 'local cancel convention');
  assert.equal(categorize({ cancelled: true }), CATEGORY.ABORTED);
  // Code provenance wins over status: a search outcome served as 404 is a
  // degraded feature, not a missing page.
  assert.equal(categorize({ status: 404, code: 'SEARCH_NO_RESULTS' }), CATEGORY.DEGRADED);
  // The composite search service's "every provider failed" code (served as
  // 502) is the degraded search feature too, not a generic server error.
  assert.equal(categorize({ status: 502, code: 'SEARCH_PROVIDER_ERROR' }), CATEGORY.DEGRADED);
  assert.equal(categorize({ status: 503, code: 'OLLAMA_OFFLINE' }), CATEGORY.CONNECTION);
  assert.equal(classifyStatus(429), CATEGORY.RATE_LIMIT);
  assert.equal(classifyStatus(undefined), null);
});

// --- 4: progress and loading never interrupt --------------------------------

test('progress and Orbit loading states never open dialogs', () => {
  for (const message of ['Thinking…', 'Searching the web…', 'Preparing a response…', 'Reviewing sources…', 'Running tests…', 'Saving…']) {
    const plan = planNotification({ intent: INTENT.PROGRESS, message });
    assert.equal(plan.display, 'none', `"${message}" must not notify`);
  }
});

// --- 5: successes are non-blocking ------------------------------------------

test('successful actions use non-blocking feedback or silence, never a dialog', () => {
  const plan = planNotification({ intent: INTENT.SUCCESS, message: 'Research task started.' });
  assert.equal(plan.display, 'toast');
  assert.equal(planNotification({ intent: INTENT.SUCCESS, message: 'Copied.', silent: true }).display, 'none');
});

// --- 6: recoverable validation stays inline ---------------------------------

test('recoverable validation keeps the field-level message and stays inline', () => {
  const plan = planNotification({
    intent: INTENT.ERROR,
    category: CATEGORY.VALIDATION,
    serverMessage: 'Amount must be greater than zero.',
    serverMessageUsable: true
  });
  assert.equal(plan.display, 'inline');
  assert.equal(plan.model.message, 'Amount must be greater than zero.');

  assert.equal(planNotification({ intent: INTENT.VALIDATION, message: 'Keep your prompt to 600 characters or fewer.' }).display, 'inline');
  assert.equal(planNotification({ intent: INTENT.WARNING, message: 'Some files were skipped: huge.bin — larger than 64 KB.' }).display, 'inline');
  assert.equal(planNotification({ intent: INTENT.INFO, message: 'No conversations yet.' }).display, 'inline');
});

// --- 7: one failure, one dialog --------------------------------------------

test('the same failure resolves to one dialog key, and a second dialog is blocked while one is open', () => {
  const input = { intent: INTENT.ERROR, category: CATEGORY.SERVER, context: 'orbit' };
  const first = planNotification(input);
  const second = planNotification(input);
  assert.equal(first.model.key, second.model.key, 'identical failures share a dedupe key');

  assert.equal(shouldOpenDialog({ open: false }), true);
  assert.equal(shouldOpenDialog({ open: true }), false, 'a propagated duplicate must not stack a second dialog');
  assert.notEqual(
    planNotification({ intent: INTENT.ERROR, category: CATEGORY.CONNECTION }).model.key,
    planNotification({ intent: INTENT.ERROR, category: CATEGORY.CONNECTION, context: 'conversations' }).model.key,
    'different copy dedupes separately'
  );
});

test('notifyError without a DOM reports what it decided instead of throwing', () => {
  // Node has no document: the DOM layer must degrade, not crash, so a
  // dialog-bound failure still resolves to a determinate display.
  const display = notifyError({ status: 403 }, { context: 'orbit' });
  assert.equal(display, 'none', 'no dialog element exists in node, so nothing is presented');
});

// --- 8: retry only where supported ------------------------------------------

test('retry actions appear only when the operation is genuinely retryable', () => {
  const retry = () => {};
  const withRetry = dialogActions({ retryable: true }, { retry });
  assert.deepEqual(withRetry.map((action) => action.id), ['retry', 'dismiss']);
  assert.equal(withRetry[0].label, 'Try again');

  assert.deepEqual(dialogActions({ retryable: false }, { retry }).map((action) => action.id), ['dismiss'],
    'non-retryable failures never offer Try again');
  assert.deepEqual(dialogActions({ retryable: true }, {}).map((action) => action.id), ['dismiss'],
    'no retry implementation means no retry button');
  for (const action of dialogActions({ retryable: true }, { retry })) {
    assert.ok(action.label && action.label.length > 0, 'every action has a visible label');
  }
  assert.equal(dialogActions({}).at(-1).label, 'Got it', 'ordinary errors dismiss with Got it');
});

// --- 9: dismissal, Escape, focus contract -----------------------------------

test('ordinary dialogs dismiss via Escape and backdrop and restore focus; critical ones block both', () => {
  const ordinary = dialogBehavior({});
  assert.equal(ordinary.escape, true);
  assert.equal(ordinary.backdropDismiss, true);
  assert.equal(ordinary.restoreFocus, true);
  assert.equal(ordinary.preventBackgroundInteraction, true, 'the modal dialog owns focus while open');

  const critical = dialogBehavior({ dismissible: false });
  assert.equal(critical.escape, false, 'a critical confirmation cannot be escape-dismissed');
  assert.equal(critical.backdropDismiss, false, 'a critical confirmation cannot be backdrop-dismissed');
  assert.equal(critical.restoreFocus, true);
});

// --- Privacy: redaction -----------------------------------------------------

test('redaction keeps stack traces and file paths out of any echoed message', () => {
  const stacked = redactDetails('Connection refused by endpoint\n    at Object.fetch (/home/user/whyspace/server.mjs:12:9)');
  assert.equal(stacked, 'Connection refused by endpoint', 'only the first line survives');
  assert.ok(!stacked.includes('server.mjs'));
  assert.equal(redactDetails('Failed reading C:\\Users\\me\\secret\\key.pem now'), 'Failed reading [path] now');
  assert.equal(redactDetails('Failed reading /home/user/.ssh/id_rsa'), 'Failed reading [path]');
  assert.ok(redactDetails('x'.repeat(500)).length <= 300, 'length is capped');
});

test('connection failures use friendly copy rather than backend text by default', () => {
  const plan = planNotification({
    intent: INTENT.ERROR,
    category: CATEGORY.CONNECTION,
    context: 'ai',
    serverMessage: 'connect ECONNREFUSED 127.0.0.1:11434'
  });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.message,
    'WHYspace couldn’t connect to your local AI model. Check that the model service is running, then try again.');
  assert.equal(plan.model.retryable, true, 'a connection failure can genuinely be retried');
});

test('conversation-load failures map to friendly copy with a working retry', () => {
  const plan = planNotification({ intent: INTENT.ERROR, category: CATEGORY.CONNECTION, context: 'conversations' });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.title, 'Couldn’t load conversations');
  assert.ok(plan.model.message.includes('saved conversations'));
  assert.deepEqual(dialogActions(plan.model, { retry: () => {} }).map((action) => action.id), ['retry', 'dismiss']);
});

// --- AI providers (Local AI / Gemini / Groq) --------------------------------

test('402 is classified as payment, not as generic validation', () => {
  assert.equal(classifyStatus(402), CATEGORY.PAYMENT);
  assert.equal(categorize({ status: 402 }), CATEGORY.PAYMENT);
  assert.equal(planNotification({ intent: INTENT.ERROR, status: 402 }).display, 'dialog',
    'a payment requirement must interrupt and inform');
});

test('AI_PROVIDER_NOT_CONFIGURED wins over HTTP status; removed codes are not special-cased', () => {
  assert.equal(categorize({ code: 'AI_PROVIDER_NOT_CONFIGURED', status: 503 }), CATEGORY.SERVER);
  // The Ollama Cloud codes were REMOVED with the provider: they no longer
  // have a provenance mapping, so an odd status cannot resurrect stale copy.
  assert.equal(categorize({ code: 'OLLAMA_CLOUD_RATE_LIMITED', status: 500 }), CATEGORY.SERVER,
    'an unlisted code falls back to status classification, never to a removed mapping');
});

test('payment and credential failures stop: dialog, no retry action, and our own copy only', () => {
  // The GENERIC (no provider context) copy is the safety net for any future
  // provider: still our wording, still no retry, still no paid path.
  const payment = planNotification({ intent: INTENT.ERROR, status: 402 });
  assert.equal(payment.display, 'dialog', 'a payment requirement must interrupt');
  assert.equal(payment.model.title, 'Usage needs payment');
  assert.equal(payment.model.retryable, false, 'payment cannot be fixed by retrying');
  assert.deepEqual(dialogActions(payment.model, { retry: () => {} }).map((action) => action.id), ['dismiss'],
    'payment offers dismissal only');
  assert.equal(/add credits|top up|purchase/i.test(payment.model.message), false, 'no paid path is ever suggested');

  const credentials = planNotification({ intent: INTENT.ERROR, category: CATEGORY.CREDENTIALS });
  assert.equal(credentials.display, 'dialog', 'rejected credentials must interrupt');
  assert.equal(credentials.model.title, 'API key not accepted');
  assert.equal(credentials.model.retryable, false, 'a rejected key cannot be fixed by retrying');
  assert.deepEqual(dialogActions(credentials.model, { retry: () => {} }).map((action) => action.id), ['dismiss'],
    'credentials offers dismissal only');
});

test('cloud context copy names ITS provider and never claims the local model failed', () => {
  for (const [context, host] of [['ai-gemini', 'Google Gemini'], ['ai-groq', 'Groq']]) {
    for (const category of [CATEGORY.CONNECTION, CATEGORY.SERVER, CATEGORY.RATE_LIMIT, CATEGORY.TIMEOUT]) {
      const plan = planNotification({ intent: INTENT.ERROR, category, context });
      assert.equal(plan.display, 'dialog');
      assert.equal(plan.model.message.includes('local AI model'), false, `${context}/${category} must not claim the local model failed`);
      assert.equal(plan.model.message.includes(host), true, `${context}/${category} must name ${host}`);
    }
    const modelPlan = planNotification({ intent: INTENT.ERROR, category: CATEGORY.MODEL, context });
    assert.equal(modelPlan.display, 'dialog');
    assert.equal(modelPlan.model.retryable, false, 'a misconfigured cloud model needs a config change, not a retry');
  }
});

test('local AI failures keep their existing wording when the local provider is selected', () => {
  const plan = planNotification({ intent: INTENT.ERROR, code: 'OLLAMA_OFFLINE', context: 'ai' });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.message,
    'WHYspace couldn’t connect to your local AI model. Check that the model service is running, then try again.');
});

test('a not-configured provider says exactly which key to add, and never offers a pointless retry', () => {
  const plan = planNotification({
    intent: INTENT.ERROR,
    code: 'AI_PROVIDER_NOT_CONFIGURED',
    status: 503,
    context: 'ai-gemini',
    serverMessage: 'No Gemini API key is configured. Add GEMINI_API_KEY to .env, then restart WHYspace.'
  });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.title, 'Gemini not configured');
  assert.equal(plan.model.message, 'Gemini has no API key yet. Add GEMINI_API_KEY to your .env file, then restart WHYspace.');
  assert.equal(plan.model.retryable, false);
  assert.deepEqual(dialogActions(plan.model, { retry: () => {} }).map((action) => action.id), ['dismiss']);

  const localPlan = planNotification({ intent: INTENT.ERROR, code: 'AI_PROVIDER_NOT_CONFIGURED', status: 503, context: 'ai' });
  assert.equal(localPlan.model.message.includes('.env file'), true);
});

test('a provider API key can never surface through notification copy', () => {
  const fakeKey = 'fake_key_value_that_must_never_appear';
  // This is exactly how chat failures are routed (serverMessageUsable: false,
  // see chatView.renderFailure): backend text arrives as `serverMessage` —
  // untrusted — and is never echoed for AI errors.
  for (const source of [
    { code: 'GEMINI_UNAUTHORIZED', status: 401, serverMessage: `rejected key ${fakeKey}` },
    { code: 'GEMINI_PAID_TIER_REQUIRED', status: 403, serverMessage: `key ${fakeKey} needs billing` },
    { code: 'GEMINI_RATE_LIMITED', status: 429, serverMessage: `rate limited for key ${fakeKey}` },
    { code: 'GROQ_UNAUTHORIZED', status: 401, serverMessage: `rejected key ${fakeKey}` },
    { status: 429, serverMessage: `rate limited for key ${fakeKey}` }
  ]) {
    const context = source.code?.startsWith('GROQ') ? 'ai-groq' : 'ai-gemini';
    const plan = planNotification({ intent: INTENT.ERROR, ...source, context, serverMessageUsable: false });
    assert.equal(plan.model.message.includes(fakeKey), false, `${source.code || 'status'} must not leak the key`);
  }
  // Even a caller that wrongly marks backend text usable can never leak key
  // material through the credential/payment categories — those are ours only.
  for (const [code, context] of [['GEMINI_UNAUTHORIZED', 'ai-gemini'], ['GROQ_UNAUTHORIZED', 'ai-groq']]) {
    const plan = planNotification({ intent: INTENT.ERROR, code, status: 401, context, serverMessageUsable: true, serverMessage: `key ${fakeKey}` });
    assert.equal(plan.model.message.includes(fakeKey), false);
  }
});

// --- Phase 2: per-provider model selection ----------------------------------

test('model failures point at Settings → AI model, and never suggest an automatic swap', () => {
  for (const context of ['ai', 'ai-gemini', 'ai-groq']) {
    const plan = planNotification({ intent: INTENT.ERROR, category: CATEGORY.MODEL, context });
    assert.equal(plan.display, 'dialog', `${context} model failures still interrupt`);
    assert.match(plan.model.message, /Settings → AI model/, `${context} tells the user where to pick another model`);
    assert.match(plan.model.message, /selected/);
  }
  assert.equal(
    planNotification({ intent: INTENT.ERROR, category: CATEGORY.MODEL, context: 'ai-gemini' }).model.retryable,
    false,
    're-running without changing the model cannot help'
  );
});

test('an invalid model name is inline validation with the picker as the fix', () => {
  assert.equal(categorize({ code: 'AI_MODEL_INVALID', status: 400 }), CATEGORY.VALIDATION);
  const plan = planNotification({ intent: INTENT.ERROR, code: 'AI_MODEL_INVALID', status: 400, context: 'ai' });
  assert.equal(plan.display, 'inline', 'the fix belongs next to the control, not in a dialog');
  assert.equal(plan.model.title, 'That model name isn’t valid');
  assert.equal(plan.model.retryable, false);
  assert.match(plan.model.message, /Settings → AI model/);
});

test('Gemini and Groq codes map to their own category, never to a generic one', () => {
  // Gemini
  assert.equal(categorize({ code: 'GEMINI_UNAUTHORIZED', status: 401 }), CATEGORY.CREDENTIALS);
  assert.equal(categorize({ code: 'GEMINI_PAID_TIER_REQUIRED', status: 403 }), CATEGORY.PAYMENT);
  assert.equal(categorize({ code: 'GEMINI_RATE_LIMITED', status: 429 }), CATEGORY.RATE_LIMIT);
  assert.equal(categorize({ code: 'GEMINI_QUOTA_EXHAUSTED', status: 429 }), CATEGORY.RATE_LIMIT);
  assert.equal(categorize({ code: 'GEMINI_MODEL_NOT_FOUND', status: 404 }), CATEGORY.MODEL);
  assert.equal(categorize({ code: 'GEMINI_REQUEST_REJECTED', status: 400 }), CATEGORY.VALIDATION);
  assert.equal(categorize({ code: 'GEMINI_UNAVAILABLE', status: 502 }), CATEGORY.SERVER);
  assert.equal(categorize({ code: 'GEMINI_OFFLINE', status: 503 }), CATEGORY.CONNECTION);
  assert.equal(categorize({ code: 'GEMINI_TIMEOUT', status: 504 }), CATEGORY.TIMEOUT);
  // Groq
  assert.equal(categorize({ code: 'GROQ_UNAUTHORIZED', status: 401 }), CATEGORY.CREDENTIALS);
  assert.equal(categorize({ code: 'GROQ_RATE_LIMITED', status: 429 }), CATEGORY.RATE_LIMIT);
  assert.equal(categorize({ code: 'GROQ_QUOTA_EXHAUSTED', status: 429 }), CATEGORY.RATE_LIMIT);
  assert.equal(categorize({ code: 'GROQ_MODEL_NOT_FOUND', status: 404 }), CATEGORY.MODEL);
  assert.equal(categorize({ code: 'GROQ_REQUEST_REJECTED', status: 400 }), CATEGORY.VALIDATION);
  assert.equal(categorize({ code: 'GROQ_UNAVAILABLE', status: 502 }), CATEGORY.SERVER);
  assert.equal(categorize({ code: 'GROQ_OFFLINE', status: 503 }), CATEGORY.CONNECTION);
  assert.equal(categorize({ code: 'GROQ_TIMEOUT', status: 504 }), CATEGORY.TIMEOUT);
  // The new 500-specific code classifies before any status.
  assert.equal(categorize({ code: 'GEMINI_INTERNAL_ERROR', status: 502 }), CATEGORY.SERVER);
});

test('HTTP 503 (temporary) and HTTP 500 (internal error) read DIFFERENTLY in the dialog', () => {
  const internal = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_INTERNAL_ERROR', status: 502, context: 'ai-gemini' });
  const unavailable = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_UNAVAILABLE', status: 502, context: 'ai-gemini' });

  assert.equal(internal.model.title, 'Gemini server error');
  assert.equal(unavailable.model.title, 'Gemini temporarily unavailable');
  assert.notEqual(internal.model.message, unavailable.model.message, 'a 500 and a 503 must never look identical');
  assert.match(internal.model.message, /internal error/i);
  assert.match(unavailable.model.message, /temporarily unavailable/i);
  // Both may help on a manual retry, but nothing ever retries on its own,
  // and both carry fixed sanitized copy only.
  assert.equal(internal.model.retryable, true);
  assert.equal(unavailable.model.retryable, true);
  for (const plan of [internal, unavailable]) {
    assert.equal(/Internal error encountered|The model is overloaded/i.test(plan.model.message), false, 'raw upstream text never reaches a dialog');
  }
});

test('each provider context names ITS host and ITS env var, never another provider', () => {
  const gemini = planNotification({ intent: INTENT.ERROR, category: CATEGORY.CONNECTION, context: 'ai-gemini' });
  assert.match(gemini.model.message, /Google Gemini/);
  assert.equal(gemini.model.message.includes('Groq'), false);
  assert.equal(gemini.model.message.includes('local AI model'), false);

  const groq = planNotification({ intent: INTENT.ERROR, category: CATEGORY.CONNECTION, context: 'ai-groq' });
  assert.match(groq.model.message, /Groq/);
  assert.equal(groq.model.message.includes('Google'), false);
  assert.equal(groq.model.message.includes('local AI model'), false);

  // Credential copy names the EXACT env var for that provider.
  const geminiKey = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_UNAUTHORIZED', status: 401, context: 'ai-gemini' });
  assert.match(geminiKey.model.message, /GEMINI_API_KEY/);
  assert.equal(geminiKey.model.message.includes('GROQ_API_KEY'), false);
  assert.equal(geminiKey.model.retryable, false, 'a rejected key needs a config change, not a retry');

  const groqKey = planNotification({ intent: INTENT.ERROR, code: 'GROQ_UNAUTHORIZED', status: 401, context: 'ai-groq' });
  assert.match(groqKey.model.message, /GROQ_API_KEY/);
  assert.equal(groqKey.model.message.includes('GEMINI_API_KEY'), false);
  assert.equal(groqKey.model.retryable, false);
});

test('an exhausted FREE quota is distinguished from a momentary rate limit', () => {
  // Temporary rate limit: waiting a moment genuinely helps — retry offered.
  const rate = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_RATE_LIMITED', status: 429, context: 'ai-gemini' });
  assert.equal(rate.model.retryable, true, 'a rate limit clears on its own');
  assert.match(rate.model.message, /Wait a moment/);

  // Exhausted quota: NOT the same message and NOT offered a pointless retry.
  const quota = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_QUOTA_EXHAUSTED', status: 429, context: 'ai-gemini' });
  assert.equal(quota.model.retryable, false, 'retrying before the reset cannot help');
  assert.match(quota.model.message, /free-tier quota is used up/);
  assert.equal(quota.model.message.includes('Wait a moment, then try again'), false, 'must not masquerade as a rate limit');

  const groqQuota = planNotification({ intent: INTENT.ERROR, code: 'GROQ_QUOTA_EXHAUSTED', status: 429, context: 'ai-groq' });
  assert.equal(groqQuota.model.retryable, false);
  assert.match(groqQuota.model.message, /free-plan quota/);
});

test('a paid-only Gemini model stops and NEVER suggests enabling billing', () => {
  const plan = planNotification({ intent: INTENT.ERROR, code: 'GEMINI_PAID_TIER_REQUIRED', status: 403, context: 'ai-gemini' });
  assert.equal(plan.display, 'dialog');
  assert.equal(plan.model.retryable, false);
  assert.match(plan.model.message, /Settings → AI model/, 'the fix is picking a free-tier model');
  assert.match(plan.model.message, /will not enable billing/);
  assert.equal(/add credits|top up|purchase/i.test(plan.model.message), false, 'no paid path is ever suggested');
  assert.deepEqual(dialogActions(plan.model, { retry: () => {} }).map((action) => action.id), ['dismiss']);
});

test('notificationContextFor maps every provider and never falls back to cloud copy', () => {
  assert.equal(notificationContextFor('ollama'), 'ai');
  assert.equal(notificationContextFor('gemini'), 'ai-gemini');
  assert.equal(notificationContextFor('groq'), 'ai-groq');
  assert.equal(notificationContextFor('ollama-cloud'), 'ai', 'the REMOVED provider resolves to local copy, never to cloud');
  assert.equal(notificationContextFor(undefined), 'ai', 'unknown providers get LOCAL copy, not cloud');
  assert.equal(notificationContextFor('mystery-provider'), 'ai');
});

test('Gemini/Groq failures never echo backend text or leak a key', () => {
  // Credential copy is in NEVER_ECHO: even a caller that explicitly marks
  // backend text usable gets OUR copy — a 401 body could embed key material.
  const model = describeError(CATEGORY.CREDENTIALS, {
    context: 'ai-gemini',
    serverMessage: '401 Unauthorized: AIzaSy-invalid-key-material',
    serverMessageUsable: true
  });
  assert.equal(model.message.includes('AIzaSy'), false, 'the raw upstream text never reaches the dialog');
  assert.match(model.message, /GEMINI_API_KEY/, 'our own configuration guidance is shown instead');

  // Chat errors are sent with serverMessageUsable: false (chatView.js), so
  // the rate-limit path shows OUR fixed copy — never upstream text.
  const groqModel = describeError(CATEGORY.RATE_LIMIT, {
    context: 'ai-groq',
    serverMessage: 'Rate limit reached for bearer gsk_secret_value',
    serverMessageUsable: false
  });
  assert.equal(groqModel.message.includes('gsk_secret_value'), false);
  assert.equal(groqModel.message.includes('bearer'), false);
  assert.match(groqModel.message, /Groq/, 'our fixed copy names the provider');
});
