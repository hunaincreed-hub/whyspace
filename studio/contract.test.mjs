// Creator Studio — contract tests: request validation, per-kind settings
// allowlists, and image size/model restrictions. These are the rules that
// keep arbitrary client input away from provider calls.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_MODELS,
  IMAGE_SIZES,
  JOB_KIND_LIST,
  JOB_STATUS,
  PROMPT_MAX_CHARS,
  TERMINAL_STATUSES,
  isTerminal,
  normaliseSettings,
  validateJobRequest,
  validatePrompt
} from './contract.mjs';

test('job statuses and kinds are fixed and terminal states are explicit', () => {
  assert.deepEqual(Object.values(JOB_STATUS), ['queued', 'processing', 'completed', 'failed', 'cancelled']);
  assert.deepEqual(JOB_KIND_LIST, ['image', 'video', 'presentation', 'document']);
  assert.deepEqual(TERMINAL_STATUSES, ['completed', 'failed', 'cancelled']);
  assert.equal(isTerminal('completed'), true);
  assert.equal(isTerminal('processing'), false);
  assert.equal(isTerminal('queued'), false);
});

test('a prompt is required and bounded', () => {
  assert.equal(validatePrompt('').ok, false);
  assert.equal(validatePrompt('   ').ok, false);
  assert.equal(validatePrompt(42).ok, false);
  assert.equal(validatePrompt('a'.repeat(PROMPT_MAX_CHARS + 1)).ok, false);
  const ok = validatePrompt('  a real prompt  ');
  assert.equal(ok.ok, true);
  assert.equal(ok.prompt, 'a real prompt');
});

test('unknown kinds and malformed settings are rejected', () => {
  assert.equal(validateJobRequest({ kind: 'hologram', prompt: 'x' }).ok, false);
  assert.equal(validateJobRequest({ kind: 'image' }).ok, false);
  assert.equal(validateJobRequest({ kind: 'image', prompt: 'x', settings: [] }).ok, false);
});

test('settings are allowlisted per kind — unknown keys never reach a provider', () => {
  const image = normaliseSettings('image', { size: '1024x1024', model: 'gpt-image-1-mini', evil: 'drop table' });
  assert.equal(image.ok, true);
  assert.deepEqual(Object.keys(image.settings).sort(), ['model', 'size']);
  assert.ok(!('evil' in image.settings));

  const presentation = normaliseSettings('presentation', { size: '1024x1024', ignored: true });
  assert.equal(presentation.ok, true);
  assert.deepEqual(presentation.settings, {});
});

test('image sizes and models are closed allowlists with honest defaults', () => {
  assert.equal(normaliseSettings('image', { size: '9999x9999' }).ok, false);
  assert.equal(normaliseSettings('image', { model: 'evil-model' }).ok, false);
  const defaulted = normaliseSettings('image', {});
  assert.equal(defaulted.ok, true);
  assert.equal(defaulted.settings.size, IMAGE_SIZES[0]);
  assert.equal(defaulted.settings.model, IMAGE_MODELS[0]);
});

test('validateJobRequest returns the trimmed, normalised request', () => {
  const result = validateJobRequest({ kind: 'image', prompt: '  a cat  ', settings: { size: '1536x1024' } });
  assert.equal(result.ok, true);
  assert.equal(result.prompt, 'a cat');
  assert.equal(result.settings.size, '1536x1024');
  assert.equal(result.settings.model, 'gpt-image-1-mini');
});
