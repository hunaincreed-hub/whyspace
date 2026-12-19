// Creator Studio — view helper tests. studioView.js keeps all DOM work inside
// initStudioView(), so every pure helper here is importable under plain
// node --test with no browser (this file proves that: the import itself is the
// first assertion — a module that touched `document` at load would throw).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  STUDIO_KINDS,
  KIND_LABELS,
  escapeHtml,
  jobStatusLabel,
  isActiveStatus,
  placeholderFor,
  settingsForKind,
  providerSummary,
  modelOf,
  formatBytes,
  truncatedPrompt,
  submitErrorText,
  createSubmitLock,
  imageSizeNote,
  initStudioView
} from './studioView.js';

test('the module imports without a DOM and exposes the four kinds', () => {
  assert.deepEqual(STUDIO_KINDS, ['image', 'video', 'presentation', 'document']);
  for (const kind of STUDIO_KINDS) {
    assert.ok(KIND_LABELS[kind], `label for ${kind}`);
    assert.ok(placeholderFor(kind).length > 0, `placeholder for ${kind}`);
  }
  assert.equal(typeof initStudioView, 'function');
});

test('escapeHtml neutralizes markup from prompts and server strings', () => {
  assert.equal(escapeHtml('<img src=x onerror="alert(1)">'), '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
  assert.equal(escapeHtml("it's & <b>fine</b>"), 'it&#39;s &amp; &lt;b&gt;fine&lt;/b&gt;');
  assert.equal(escapeHtml(null), '');
  assert.equal(escapeHtml(undefined), '');
  assert.equal(escapeHtml(42), '42');
});

test('jobStatusLabel maps every contract status and passes nothing through silently', () => {
  assert.equal(jobStatusLabel('queued'), 'Queued');
  assert.equal(jobStatusLabel('processing'), 'Processing');
  assert.equal(jobStatusLabel('completed'), 'Completed');
  assert.equal(jobStatusLabel('failed'), 'Failed');
  assert.equal(jobStatusLabel('cancelled'), 'Cancelled');
  assert.equal(jobStatusLabel(''), '');
  assert.equal(jobStatusLabel(null), '');
});

test('isActiveStatus drives polling only for queued/processing jobs', () => {
  assert.equal(isActiveStatus('queued'), true);
  assert.equal(isActiveStatus('processing'), true);
  assert.equal(isActiveStatus('completed'), false);
  assert.equal(isActiveStatus('failed'), false);
  assert.equal(isActiveStatus('cancelled'), false);
  assert.equal(isActiveStatus(undefined), false);
});

test('settingsForKind sends the size only for images', () => {
  assert.deepEqual(settingsForKind('image', '1024x1536'), { size: '1024x1536' });
  assert.deepEqual(settingsForKind('image', undefined), {});
  assert.deepEqual(settingsForKind('presentation', '1024x1024'), {}, 'other kinds never send image settings');
  assert.deepEqual(settingsForKind('document', '1024x1024'), {});
  assert.deepEqual(settingsForKind('video', '1024x1024'), {});
});

test('providerSummary is honest for a configured image provider', () => {
  const kinds = [
    { kind: 'image', providers: [{ id: 'openai-image', configured: true, requires: ['OPENAI_API_KEY'] }] }
  ];
  const summary = providerSummary(kinds, 'image');
  assert.equal(summary.state, 'ready');
  assert.match(summary.text, /configured/i);
  assert.ok(!/sk-/.test(summary.text), 'never echoes a key');
});

test('providerSummary for images names the exact env var when missing', () => {
  const kinds = [
    { kind: 'image', providers: [{ id: 'openai-image', configured: false, requires: ['OPENAI_API_KEY'] }] }
  ];
  const summary = providerSummary(kinds, 'image');
  assert.equal(summary.state, 'missing');
  assert.match(summary.text, /OPENAI_API_KEY/);
  assert.match(summary.text, /\.env/);
});

test('providerSummary with multiple image providers reports each real provider honestly', () => {
  const kinds = [{
    kind: 'image',
    providers: [
      { id: 'cloudflare-image', label: 'Cloudflare Workers AI', configured: false, requires: ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN'] },
      { id: 'openai-image', label: 'OpenAI Images', configured: false, requires: ['OPENAI_API_KEY'] }
    ]
  }];
  const missing = providerSummary(kinds, 'image');
  assert.equal(missing.state, 'missing');
  assert.match(missing.text, /CF_ACCOUNT_ID/);
  assert.match(missing.text, /CF_WORKERS_AI_API_TOKEN/);
  assert.match(missing.text, /OPENAI_API_KEY/);
  assert.match(missing.text, /\.env/);
  assert.ok(!/· configured/.test(missing.text), 'never claims readiness while nothing is configured');

  const ready = providerSummary([{
    kind: 'image',
    providers: [
      { id: 'cloudflare-image', label: 'Cloudflare Workers AI', configured: true, requires: ['CF_ACCOUNT_ID', 'CF_WORKERS_AI_API_TOKEN'] },
      { id: 'openai-image', label: 'OpenAI Images', configured: false, requires: ['OPENAI_API_KEY'] }
    ]
  }], 'image');
  assert.equal(ready.state, 'ready');
  assert.match(ready.text, /Cloudflare Workers AI/);
  assert.ok(!/OpenAI Images · configured/.test(ready.text), 'only configured providers are named as configured');
  assert.ok(!/(sk-|Bearer|api[_-]?key\s*=)/i.test(ready.text), 'never echoes secret material');
});

test('modelOf reads the model that actually ran from output meta, never settings.model', () => {
  assert.equal(modelOf(undefined), null);
  assert.equal(modelOf({ settings: { model: 'gpt-image-1-mini' } }), null, 'settings alone never claim a model');
  assert.equal(
    modelOf({ settings: { model: 'gpt-image-1-mini' }, outputs: [{ meta: { model: '@cf/black-forest-labs/flux-1-schnell' } }] }),
    '@cf/black-forest-labs/flux-1-schnell'
  );
});

test('providerSummary for video lists every candidate credential, never a fake provider', () => {
  const kinds = [{
    kind: 'video',
    providers: [],
    requirements: [
      { provider: 'Replicate', envVar: 'REPLICATE_API_TOKEN' },
      { provider: 'Stability AI', envVar: 'STABILITY_API_KEY' },
      { provider: 'fal.ai', envVar: 'FAL_KEY' }
    ]
  }];
  const summary = providerSummary(kinds, 'video');
  assert.equal(summary.state, 'missing');
  assert.match(summary.text, /REPLICATE_API_TOKEN/);
  assert.match(summary.text, /STABILITY_API_KEY/);
  assert.match(summary.text, /FAL_KEY/);
  assert.ok(!/\bworking\b|\bready\b|\bavailable\b/i.test(summary.text), 'missing config is never described as working');
});

test('providerSummary for local kinds reports no-key operation', () => {
  const kinds = [
    { kind: 'presentation', providers: [{ id: 'local', configured: true, requires: [] }] },
    { kind: 'document', providers: [{ id: 'local', configured: true, requires: [] }] }
  ];
  assert.equal(providerSummary(kinds, 'presentation').state, 'ready');
  assert.match(providerSummary(kinds, 'document').text, /no API key/i);
});

test('providerSummary never claims knowledge for an unknown kind list', () => {
  const summary = providerSummary([], 'image');
  assert.equal(summary.state, 'unknown');
  assert.equal(providerSummary(null, 'image').state, 'unknown');
  assert.equal(providerSummary(undefined, 'video').state, 'unknown');
});

test('formatBytes renders human-readable sizes and rejects nonsense', () => {
  assert.equal(formatBytes(0), '0 B');
  assert.equal(formatBytes(-5), '0 B');
  assert.equal(formatBytes(null), '0 B');
  assert.equal(formatBytes(undefined), '0 B');
  assert.equal(formatBytes(512), '512 B');
  assert.equal(formatBytes(2048), '2.0 KB');
  assert.equal(formatBytes(13972), '13.6 KB');
  assert.equal(formatBytes(5 * 1024 * 1024), '5.0 MB');
});

test('truncatedPrompt collapses whitespace and bounds the display length', () => {
  assert.equal(truncatedPrompt('  a   b \n c  '), 'a b c');
  assert.equal(truncatedPrompt('short'), 'short');
  assert.equal(truncatedPrompt(null), '');
  const long = 'x'.repeat(400);
  const truncated = truncatedPrompt(long);
  assert.equal(truncated.length, 130);
  assert.ok(truncated.endsWith('…'));
  assert.equal(truncatedPrompt('y'.repeat(400), 20).length, 20);
  // Two paragraphs become one line for the compact history row.
  assert.ok(!truncatedPrompt('line one\n\nline two').includes('\n'));
});

test('submitErrorText prefers the server message, then builds honest config text', () => {
  assert.equal(
    submitErrorText({ message: 'Image generation is not configured: OPENAI_API_KEY is missing from .env.' }),
    'Image generation is not configured: OPENAI_API_KEY is missing from .env.'
  );
  assert.equal(
    submitErrorText({ error: 'PROVIDER_NOT_CONFIGURED', requires: ['REPLICATE_API_TOKEN'] }),
    'PROVIDER_NOT_CONFIGURED Set REPLICATE_API_TOKEN in .env and restart WHYspace.'
  );
  assert.equal(
    submitErrorText({ error: 'PROVIDER_NOT_CONFIGURED', requires: ['A', 'B'] }),
    'PROVIDER_NOT_CONFIGURED Set A, B in .env and restart WHYspace.'
  );
  assert.equal(submitErrorText({ error: 'Bad request.' }), 'Bad request.');
  assert.equal(submitErrorText(null), 'The generation request failed.');
  assert.equal(submitErrorText('a string'), 'The generation request failed.');
  assert.equal(submitErrorText({}), 'The generation request failed.');
});

test('createSubmitLock admits exactly one rapid submission and releases for the next legitimate run', () => {
  const lock = createSubmitLock();
  assert.equal(lock.held, false, 'starts unlocked');

  // Five rapid clicks / repeated form submits: only the FIRST wins.
  const results = Array.from({ length: 5 }, () => lock.begin());
  assert.deepEqual(results, [true, false, false, false, false]);
  assert.equal(lock.held, true, 'the lock stays held while the first request runs');

  // The submission finishes → end() releases it…
  lock.end();
  assert.equal(lock.held, false);

  // …so a legitimate consecutive generation is allowed (never blocked).
  assert.equal(lock.begin(), true);
  lock.end();

  // end() without a held lock is harmless (double-finally safety).
  lock.end();
  assert.equal(lock.held, false);
  assert.equal(lock.begin(), true, 'still usable after an extra end()');
  lock.end();
});

test('imageSizeNote is honest about which provider honors the Size selection', () => {
  const cloudflareFirst = [{
    kind: 'image',
    providers: [
      { id: 'cloudflare-image', label: 'Cloudflare Workers AI', configured: true, requires: ['CF_ACCOUNT_ID'], honorsSize: false },
      { id: 'openai-image', label: 'OpenAI Images', configured: true, requires: ['OPENAI_API_KEY'], honorsSize: true }
    ]
  }];

  // FLUX.1 Schnell (Cloudflare, the registered default) ignores size: the
  // caption must NOT pretend the selection was applied.
  const note = imageSizeNote('image', cloudflareFirst);
  assert.ok(typeof note === 'string' && note.length > 0, 'a caption is shown for image jobs');
  assert.match(note, /Cloudflare Workers AI/, 'names the provider that will actually serve the job');
  assert.match(note, /not applied/, 'says the Size selection is not applied');
  assert.match(note, /chooses the output dimensions/i, 'says the model controls the dimensions');
  assert.ok(!/selection is applied|size is applied|will be applied/i.test(note), 'never claims the selection was applied');
  assert.match(note, /actual measured dimensions/, 'points at the measured reality');

  // OpenAI honors size — the caption says so, without over-promising exact output.
  const openaiOnly = [{ kind: 'image', providers: [{ id: 'openai-image', label: 'OpenAI Images', configured: true, requires: ['OPENAI_API_KEY'], honorsSize: true }] }];
  const applied = imageSizeNote('image', openaiOnly);
  assert.match(applied, /Size is applied when OpenAI Images generates/);
  assert.ok(!/guarantee|exactly/i.test(applied), 'no invented guarantees');

  // Unknown size support → neutral, honest wording that claims neither way.
  const unknown = imageSizeNote('image', [{ kind: 'image', providers: [{ id: 'x', label: 'X', configured: true, requires: [] }] }]);
  assert.match(unknown, /depends on the image provider/);
  assert.ok(!/is applied|not applied/.test(unknown), 'takes no side it cannot prove');

  // Hidden when it would be speculative: nothing configured, no entry, other kinds.
  assert.equal(imageSizeNote('image', []), null, 'no provider list → no claim');
  assert.equal(imageSizeNote('image', null), null);
  assert.equal(
    imageSizeNote('image', [{ kind: 'image', providers: [{ id: 'cloudflare-image', configured: false, requires: ['CF_ACCOUNT_ID'] }] }]),
    null,
    'unconfigured → the config note already speaks; no size claim'
  );
  assert.equal(imageSizeNote('presentation', cloudflareFirst), null, 'non-image kinds never show an image-size note');
  assert.equal(imageSizeNote('document', cloudflareFirst), null);
  assert.equal(imageSizeNote('video', cloudflareFirst), null);
  assert.equal(imageSizeNote(undefined, cloudflareFirst), null);
});
