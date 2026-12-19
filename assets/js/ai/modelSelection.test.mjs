// Settings > AI model — the pure selection rules (assets/js/ai/modelSelection.js).
// These pin the behaviour this phase adds:
//   1. one strict model-name rule, identical in spirit to the server's,
//   2. per-owner, per-provider storage keys (the existing settings pattern),
//   3. an implausible stored value reads as "no selection" — never as a name
//      to send upstream, and never as a reason to pick something else,
//   4. a selection missing from the current listing is KEPT and flagged,
//   5. with no selection, the provider's configured default is what will run.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODEL_NAME_MAX,
  MODEL_STATUS,
  buildModelOptions,
  capabilitySummary,
  decodeConversationSelection,
  deriveModelStatus,
  encodeConversationSelection,
  groupModelsByProvider,
  isSelectableModelName,
  modelAvailabilityLabel,
  modelAvailabilitySuffix,
  modelChipLabel,
  modelLocationLabel,
  modelStatusTone,
  modelStatusLabel,
  modelStorageKey,
  readStoredModel,
  writeStoredModel
} from './modelSelection.js';

const installStorage = (t, initial = {}) => {
  const store = new Map(Object.entries(initial));
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key)
  };
  globalThis.localStorage = storage;
  t.after(() => { delete globalThis.localStorage; });
  return storage;
};

test('only plausible model names are accepted', () => {
  for (const valid of ['qwen2.5:3b', 'llama3.2:1b', 'openai/gpt-oss-20b', 'glm-5.3-flash', 'a'.repeat(MODEL_NAME_MAX)]) {
    assert.equal(isSelectableModelName(valid), true, `${valid} should be accepted`);
  }
  for (const invalid of ['', '   ', 'bad model', '-leading', '<script>', 'x'.repeat(MODEL_NAME_MAX + 1), 'a;b']) {
    assert.equal(isSelectableModelName(invalid), false, `${invalid} should be rejected`);
  }
});

test('model selections are stored with the existing per-owner pattern, one key per provider', () => {
  assert.equal(modelStorageKey('ollama', 'owner-1'), 'whyspace-ai-model:ollama:owner-1');
  assert.equal(modelStorageKey('groq', 'owner-1'), 'whyspace-ai-model:groq:owner-1');
  assert.notEqual(modelStorageKey('ollama', 'owner-1'), modelStorageKey('ollama', 'owner-2'),
    'two accounts never share a model selection');
  assert.notEqual(modelStorageKey('ollama', 'owner-1'), modelStorageKey('groq', 'owner-1'),
    'each provider keeps its own selection');
  assert.equal(modelStorageKey('ollama', ''), 'whyspace-ai-model:ollama:guest');
});

test('a stored selection round-trips, and an implausible one reads as "no selection"', (t) => {
  const storage = installStorage(t, {
    'whyspace-ai-model:ollama:guest': 'llama3.2:1b',
    'whyspace-ai-model:groq:guest': 'not a model name'
  });
  assert.equal(readStoredModel(storage, modelStorageKey('ollama', 'guest')), 'llama3.2:1b');
  assert.equal(readStoredModel(storage, modelStorageKey('groq', 'guest')), '',
    'a tampered value is dropped instead of being sent to a provider');

  assert.equal(writeStoredModel(storage, 'whyspace-ai-model:ollama:guest', '  qwen2.5:3b  '), true);
  assert.equal(storage.getItem('whyspace-ai-model:ollama:guest'), 'qwen2.5:3b', 'values are trimmed on write');
  assert.equal(writeStoredModel(storage, 'whyspace-ai-model:ollama:guest', 'bad name'), false);
  assert.equal(storage.getItem('whyspace-ai-model:ollama:guest'), 'qwen2.5:3b', 'an invalid write changes nothing');
});

test('the picker lists the current selection first-class, flagged when it is not in the listing', () => {
  const built = buildModelOptions({
    models: [{ name: 'a-model' }, { name: 'b-model' }],
    selected: 'gone-model',
    defaultModel: 'a-model'
  });
  assert.equal(built.active, 'gone-model', 'the selection is still what is shown');
  assert.equal(built.selectionMissing, true, 'and the UI can say it is not in the list');
  const selected = built.options.find((option) => option.value === 'gone-model');
  assert.ok(selected, 'the missing selection is never dropped from the control');
  assert.equal(selected.listed, false);
  assert.equal(selected.isSelected, true);
  assert.equal(built.empty, false);
});

test('with no stored selection the configured default is what will run', () => {
  const built = buildModelOptions({
    models: [{ name: 'a-model' }, { name: 'b-model' }],
    selected: '',
    defaultModel: 'b-model'
  });
  assert.equal(built.active, 'b-model');
  assert.equal(built.selectionMissing, false);
  assert.equal(built.options.find((option) => option.value === 'b-model').isDefault, true);

  const unlistedDefault = buildModelOptions({ models: [{ name: 'a-model' }], selected: '', defaultModel: 'env-model' });
  assert.equal(unlistedDefault.active, 'env-model');
  assert.equal(unlistedDefault.options.find((option) => option.value === 'env-model').listed, false,
    'the default stays visible even when it is not installed/listed');
});

test('an empty listing degrades to the selection alone, and duplicates or junk are ignored', () => {
  const none = buildModelOptions({ models: [], selected: '', defaultModel: '' });
  assert.deepEqual(none.options, []);
  assert.equal(none.active, '');
  assert.equal(none.empty, true);

  const messy = buildModelOptions({
    models: [{ name: 'b-model' }, { name: 'b-model' }, { name: 'bad model' }, 'c-model'],
    selected: 'b-model',
    defaultModel: 'b-model'
  });
  assert.deepEqual(messy.options.map((option) => option.value), ['b-model', 'c-model'],
    'listing order is preserved, duplicates and invalid names collapse');
});

test('the picker says whether a model is installed locally or hosted remotely', () => {
  assert.equal(modelLocationLabel('local'), 'Installed on this computer');
  assert.equal(modelLocationLabel('cloud', 'gemini'), 'Hosted by Google Gemini', 'Gemini names Google as its host');
  assert.equal(modelLocationLabel('cloud', 'groq'), 'Hosted by Groq', 'Groq names itself as its host');
  assert.equal(modelLocationLabel('cloud', 'ollama-cloud'), 'Hosted by the cloud provider', 'the removed provider gets no fabricated host name');
  assert.equal(modelLocationLabel('cloud'), 'Hosted by the cloud provider', 'an unknown host is never mislabelled');
  assert.equal(modelLocationLabel(null), 'Models for this provider');
});

test('verified availability rides into the options and produces honest suffixes', () => {
  const built = buildModelOptions({
    models: [
      { name: 'gemini-3.5-flash-lite', availability: 'WORKING' },
      { name: 'gemini-4-argon', availability: 'QUOTA_EXHAUSTED' },
      { name: 'gemini-3.7-flash', availability: 'TEMPORARILY_UNAVAILABLE' },
      { name: 'gemini-future-model', availability: 'UNVERIFIED' },
      // Providers that carry no availability field behave exactly as before.
      { name: 'qwen2.5:3b' },
      'plain-string-model'
    ],
    selected: '',
    defaultModel: 'gemini-3.5-flash-lite'
  });

  const byValue = Object.fromEntries(built.options.map((option) => [option.value, option.availability]));
  assert.equal(byValue['gemini-3.5-flash-lite'], 'WORKING');
  assert.equal(byValue['gemini-4-argon'], 'QUOTA_EXHAUSTED');
  assert.equal(byValue['gemini-3.7-flash'], 'TEMPORARILY_UNAVAILABLE');
  assert.equal(byValue['gemini-future-model'], 'UNVERIFIED');
  assert.equal(byValue['qwen2.5:3b'], null, 'a provider without the field is untouched');
  assert.equal(byValue['plain-string-model'], null);

  // Availability is metadata, never a filter: annotated models still appear.
  assert.deepEqual(built.options.map((option) => option.value), [
    'gemini-3.5-flash-lite', 'gemini-4-argon', 'gemini-3.7-flash', 'gemini-future-model', 'qwen2.5:3b', 'plain-string-model'
  ]);

  // Only actionable states get a suffix; working/unverified stay clean.
  assert.equal(modelAvailabilitySuffix('QUOTA_EXHAUSTED'), ' — free quota used up');
  assert.equal(modelAvailabilitySuffix('TEMPORARILY_UNAVAILABLE'), ' — temporarily unavailable');
  assert.equal(modelAvailabilitySuffix('UNSUPPORTED'), ' — not offered');
  assert.equal(modelAvailabilitySuffix('WORKING'), '');
  assert.equal(modelAvailabilitySuffix('UNVERIFIED'), '', 'unverified is never claimed available — and never bad-mouthed');
  assert.equal(modelAvailabilitySuffix(null), '');
  assert.equal(modelAvailabilitySuffix(undefined), '');
  assert.equal(modelAvailabilityLabel('NOT_LISTED'), 'not in the current model list');

  // The health status line uses the SAME labels (server sends modelStatus).
  assert.equal(modelAvailabilityLabel('QUOTA_EXHAUSTED'), 'free quota used up');
  assert.equal(modelAvailabilityLabel('WORKING'), '');
});

// --- Composer model selector: status derivation (pure) -----------------------
// The selector may only show a status the SERVER reported. These cases pin
// that nothing is dressed up as "available" and every failure state the spec
// names is distinguishable.

test('a model is Available ONLY because a health probe said ONLINE', () => {
  assert.equal(deriveModelStatus({ health: { status: 'ONLINE' } }), MODEL_STATUS.AVAILABLE);
  // A listing alone is what a PROVIDER publishes — not proof this account
  // can use it — so it is never rendered as "available".
  assert.equal(deriveModelStatus({}), MODEL_STATUS.UNKNOWN);
  assert.equal(deriveModelStatus({ availability: 'WORKING' }), MODEL_STATUS.UNKNOWN);
  assert.equal(deriveModelStatus(null), MODEL_STATUS.UNKNOWN);
});

test('every failure state the selector must distinguish maps to its OWN status', () => {
  // Not configured: no credential/daemon configuration.
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'AI_PROVIDER_NOT_CONFIGURED' } }), MODEL_STATUS.NOT_CONFIGURED);
  // Auth failed: the provider rejected the key (any provider's code).
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GEMINI_UNAUTHORIZED' } }), MODEL_STATUS.AUTH_FAILED);
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GROQ_UNAUTHORIZED' } }), MODEL_STATUS.AUTH_FAILED);
  // Rate limited / free quota used up.
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GROQ_RATE_LIMITED' } }), MODEL_STATUS.RATE_LIMITED);
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GEMINI_RATE_LIMITED' } }), MODEL_STATUS.RATE_LIMITED);
  assert.equal(deriveModelStatus({ availability: 'QUOTA_EXHAUSTED' }), MODEL_STATUS.RATE_LIMITED);
  // Temporarily unavailable: offline/unreachable/timeout, any provider.
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'OLLAMA_OFFLINE' } }), MODEL_STATUS.UNAVAILABLE);
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GEMINI_UNAVAILABLE' } }), MODEL_STATUS.UNAVAILABLE);
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'GEMINI_TIMEOUT' } }), MODEL_STATUS.UNAVAILABLE);
  assert.equal(deriveModelStatus({ availability: 'TEMPORARILY_UNAVAILABLE' }), MODEL_STATUS.UNAVAILABLE);
  // A confirmed 404 model is "not offered" — distinct from a temporary outage.
  assert.equal(deriveModelStatus({ availability: 'UNSUPPORTED' }), MODEL_STATUS.NOT_OFFERED);
  // Local model not installed on this machine.
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'OLLAMA_MODEL_NOT_FOUND' } }), MODEL_STATUS.MODEL_MISSING);
  // A failure with no recognised code is still a failure — never "available".
  assert.equal(deriveModelStatus({ health: { status: 'OFFLINE', code: 'SOMETHING_NEW' } }), MODEL_STATUS.UNAVAILABLE);
});

test('an explicit health code wins over the listing annotation (live beats snapshot)', () => {
  assert.equal(
    deriveModelStatus({ health: { status: 'ONLINE', code: 'GROQ_RATE_LIMITED' }, availability: 'WORKING' }),
    MODEL_STATUS.RATE_LIMITED,
    'a live rate-limit answer is not hidden behind a stale WORKING snapshot'
  );
  // A model-specific snapshot still refines a PROVIDER-level ONLINE probe:
  // the probe said the provider answers, the snapshot says THIS model has no
  // quota left — the model-specific fact is the one the user can act on.
  assert.equal(
    deriveModelStatus({ health: { status: 'ONLINE' }, availability: 'QUOTA_EXHAUSTED' }),
    MODEL_STATUS.RATE_LIMITED
  );
  // When the probe named the model, ITS modelStatus is the availability.
  assert.equal(
    deriveModelStatus({ health: { status: 'ONLINE', modelStatus: 'WORKING' } }),
    MODEL_STATUS.AVAILABLE
  );
  assert.equal(
    deriveModelStatus({ health: { status: 'ONLINE', modelStatus: 'QUOTA_EXHAUSTED' } }),
    MODEL_STATUS.RATE_LIMITED
  );
  assert.equal(
    deriveModelStatus({ health: { status: 'ONLINE', modelStatus: 'TEMPORARILY_UNAVAILABLE' } }),
    MODEL_STATUS.UNAVAILABLE
  );
});

test('status labels and tones are honest and stable for the UI', () => {
  assert.equal(modelStatusLabel(MODEL_STATUS.AVAILABLE), 'Available');
  assert.equal(modelStatusLabel(MODEL_STATUS.NOT_CONFIGURED), 'Not configured');
  assert.equal(modelStatusLabel(MODEL_STATUS.AUTH_FAILED), 'Auth failed');
  assert.equal(modelStatusLabel(MODEL_STATUS.RATE_LIMITED), 'Rate limited');
  assert.equal(modelStatusLabel(MODEL_STATUS.UNAVAILABLE), 'Temporarily unavailable');
  assert.equal(modelStatusLabel(MODEL_STATUS.MODEL_MISSING), 'Not installed');
  assert.equal(modelStatusLabel(MODEL_STATUS.NOT_OFFERED), 'Not offered');
  // An unknown/never-probed status falls back to an honest word, not "Available".
  assert.equal(modelStatusLabel('anything-else'), 'Status unknown');
  assert.equal(modelStatusLabel(undefined), 'Status unknown');

  assert.equal(modelStatusTone(MODEL_STATUS.AVAILABLE), 'ok');
  assert.equal(modelStatusTone(MODEL_STATUS.UNKNOWN), 'muted');
  assert.equal(modelStatusTone(MODEL_STATUS.NOT_CONFIGURED), 'warn');
  assert.equal(modelStatusTone(MODEL_STATUS.MODEL_MISSING), 'warn');
  assert.equal(modelStatusTone(MODEL_STATUS.NOT_OFFERED), 'warn');
  assert.equal(modelStatusTone(MODEL_STATUS.AUTH_FAILED), 'error');
  assert.equal(modelStatusTone(MODEL_STATUS.RATE_LIMITED), 'error');
  assert.equal(modelStatusTone(MODEL_STATUS.UNAVAILABLE), 'error');
});

// --- Composer model selector: grouping (pure) --------------------------------

test('listings group by provider in order, with verified metadata only', () => {
  const groups = groupModelsByProvider([
    {
      providerId: 'ollama', providerLabel: 'Ollama', location: 'local', defaultModel: 'qwen2.5:3b',
      status: 'ONLINE', models: [{ name: 'qwen2.5:3b', capabilities: ['text-generation'] }, { name: 'llama3.2:1b' }]
    },
    {
      providerId: 'gemini', providerLabel: 'Google Gemini', location: 'cloud', defaultModel: 'gemini-3.5-flash-lite',
      status: 'ONLINE', models: [{ name: 'gemini-3.5-flash-lite', availability: 'WORKING', capabilities: ['text-generation', 'thinking'], parameterSize: '1M ctx' }]
    },
    {
      providerId: 'groq', providerLabel: 'Groq', location: 'cloud', defaultModel: 'openai/gpt-oss-20b',
      status: 'OFFLINE', code: 'GROQ_RATE_LIMITED', message: 'Groq is limiting requests right now.', models: []
    }
  ]);

  assert.deepEqual(groups.map((group) => group.providerId), ['ollama', 'gemini', 'groq'], 'registry order is preserved');
  assert.equal(groups[0].count, 2);
  assert.equal(groups[0].models[0].name, 'qwen2.5:3b');
  assert.deepEqual(groups[0].models[0].capabilities, ['text-generation'], 'only verified capability strings ride along');
  assert.equal(groups[1].models[0].availability, 'WORKING');
  assert.equal(groups[1].models[0].parameterSize, '1M ctx');
  // A provider with NO models stays visible so its group header can explain why.
  assert.equal(groups[2].count, 0);
  assert.equal(groups[2].providerStatus, 'OFFLINE');
  assert.equal(groups[2].providerCode, 'GROQ_RATE_LIMITED');
  assert.equal(groups[2].providerMessage, 'Groq is limiting requests right now.');
});

test('grouping drops junk, dedupes models, and never invents a group', () => {
  const groups = groupModelsByProvider([
    { providerId: 'ollama', providerLabel: 'Ollama', models: [{ name: 'qwen2.5:3b' }, { name: 'qwen2.5:3b' }, { name: 'bad model' }, 'plain-name'] },
    { providerId: '', providerLabel: 'No id', models: [{ name: 'x' }] },
    null,
    'not-an-object',
    { providerLabel: 'Also no id', models: [{ name: 'y' }] }
  ]);
  assert.equal(groups.length, 1, 'entries without a provider id never become a group');
  assert.deepEqual(groups[0].models.map((model) => model.name), ['qwen2.5:3b', 'plain-name'],
    'duplicates and invalid names collapse; listing order survives');
  assert.equal(groupModelsByProvider().length, 0);
  assert.equal(groupModelsByProvider(null).length, 0);
});

test('capability copy comes from the listing alone, formatted but never invented', () => {
  assert.equal(capabilitySummary(['text-generation', 'thinking']), 'Text · Thinking');
  assert.equal(capabilitySummary(['vision']), 'Vision');
  assert.equal(capabilitySummary(['tools']), 'Tools');
  // An unknown key is formatted from the string the SERVER sent — not dropped,
  // not renamed to something more impressive.
  assert.equal(capabilitySummary(['audio-in']), 'Audio In');
  // Duplicates collapse, non-strings are ignored, empty means no claim.
  assert.equal(capabilitySummary(['text-generation', 'text-generation']), 'Text');
  assert.equal(capabilitySummary([42, null, '']), '');
  assert.equal(capabilitySummary([]), '');
  assert.equal(capabilitySummary(undefined), '');
});

test('the chip label shows the selection, else the default, else the provider — never a claim', () => {
  assert.equal(modelChipLabel({ model: 'llama3.2:1b', defaultModel: 'qwen2.5:3b', providerLabel: 'Ollama' }), 'llama3.2:1b');
  assert.equal(modelChipLabel({ model: '', defaultModel: 'qwen2.5:3b', providerLabel: 'Ollama' }), 'qwen2.5:3b',
    'no selection means the configured default — what would actually run');
  assert.equal(modelChipLabel({ model: 'bad model', defaultModel: 'qwen2.5:3b', providerLabel: 'Ollama' }), 'qwen2.5:3b',
    'an implausible stored value never reaches the chip');
  assert.equal(modelChipLabel({ model: '', defaultModel: '', providerLabel: 'Groq' }), 'Groq');
  assert.equal(modelChipLabel({}), 'Select model');
});

// --- Per-conversation model memory (pure codec) ------------------------------
// A conversation records the provider + model it used as `provider|model`.
// The pipe is outside MODEL_NAME_PATTERN, so the encoding can never collide
// with a real model name — and a legacy bare name decodes with NO provider
// so the caller keeps its current selection instead of guessing.

test('a conversation selection round-trips provider and model', () => {
  const encoded = encodeConversationSelection({ provider: 'gemini', model: 'gemini-3.5-flash-lite' });
  assert.equal(encoded, 'gemini|gemini-3.5-flash-lite');
  assert.deepEqual(decodeConversationSelection(encoded), { provider: 'gemini', model: 'gemini-3.5-flash-lite' });

  for (const [provider, model] of [
    ['ollama', 'qwen2.5:3b'],
    ['groq', 'openai/gpt-oss-20b'],
    ['ollama', 'llama3.2:1b']
  ]) {
    assert.deepEqual(
      decodeConversationSelection(encodeConversationSelection({ provider, model })),
      { provider, model },
      `${provider}/${model} must survive the round-trip`
    );
  }
});

test('a provider with no explicit model records as "provider default"', () => {
  const encoded = encodeConversationSelection({ provider: 'groq', model: '' });
  assert.equal(encoded, 'groq|');
  assert.deepEqual(decodeConversationSelection(encoded), { provider: 'groq', model: '' },
    'empty model means "this provider’s configured default" — preserved as-is');
});

test('junk input never produces a selection to send', () => {
  // Nothing valid at all → no record.
  assert.equal(encodeConversationSelection({ provider: '', model: '' }), '');
  assert.equal(encodeConversationSelection({ provider: 'not a provider!', model: 'bad model' }), '');
  // Model only: no provider is recorded rather than a fabricated one.
  assert.equal(encodeConversationSelection({ provider: '', model: 'qwen2.5:3b' }), 'qwen2.5:3b');
  // Provider only, invalid model dropped.
  assert.equal(encodeConversationSelection({ provider: 'gemini', model: 'bad model' }), 'gemini|');

  assert.deepEqual(decodeConversationSelection(''), { provider: '', model: '' });
  assert.deepEqual(decodeConversationSelection(null), { provider: '', model: '' });
  assert.deepEqual(decodeConversationSelection('bad model'), { provider: '', model: '' });
  // A tampered provider segment is dropped; the model half stays usable.
  assert.deepEqual(decodeConversationSelection('NOT a provider|qwen2.5:3b'), { provider: '', model: 'qwen2.5:3b' });
});

test('a legacy conversation (bare model name) decodes with NO provider — never a guess', () => {
  const decoded = decodeConversationSelection('llama3.2:1b');
  assert.deepEqual(decoded, { provider: '', model: 'llama3.2:1b' },
    'the model is readable, but WHICH provider used it is unknown');
  // A model name cannot contain the separator, so old rows cannot be
  // misparsed as a provider pair.
  assert.equal(encodeConversationSelection({ provider: '', model: 'openai/gpt-oss-20b' }).includes('|'), false);
});
