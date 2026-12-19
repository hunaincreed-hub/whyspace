// Tests for the shared icon system (assets/js/ui/icons.js).
// Guards the two invariants the UI depends on: every icon name resolves to
// valid svg markup, and the module stays safe to import under plain node
// (orbitView.test.mjs and the other suites import it transitively).

import test from 'node:test';
import assert from 'node:assert/strict';
import { ICONS, icon, hasIcon, mountIconSprite } from './icons.js';

test('every icon entry is non-empty svg element markup', () => {
  const names = Object.keys(ICONS);
  assert.ok(names.length >= 30, `expected the full icon set, got ${names.length}`);
  for (const [name, body] of Object.entries(ICONS)) {
    assert.equal(typeof body, 'string', `${name} must be a string`);
    assert.ok(body.trim().length > 0, `${name} must not be empty`);
    assert.match(body, /^<(path|circle|rect|line|polyline|polygon)\b/, `${name} must start with a drawable element`);
    assert.ok(!body.includes('<svg'), `${name} must contain inner markup only, not a nested <svg>`);
  }
});

test('icon() renders a 24x24 stroke-based svg, hidden from assistive tech by default', () => {
  const markup = icon('trash-2');
  assert.match(markup, /^<svg /);
  assert.match(markup, /viewBox="0 0 24 24"/);
  assert.match(markup, /fill="none"/);
  assert.match(markup, /stroke="currentColor"/);
  assert.match(markup, /stroke-width="2"/);
  assert.match(markup, /aria-hidden="true"/);
  assert.ok(!markup.includes('role="img"'), 'decorative icons must not claim a role');
});

test('icon() honors size, className, and label options', () => {
  const sized = icon('x', { size: 16 });
  assert.match(sized, /width="16" height="16"/);
  const classed = icon('x', { className: 'icon-sm' });
  assert.match(classed, /class="icon icon-sm"/);
  const labeled = icon('x', { label: 'Close' });
  assert.match(labeled, /role="img"/);
  assert.match(labeled, /aria-label="Close"/);
  assert.ok(!labeled.includes('aria-hidden'));
});

test('icon() returns an empty string for unknown names instead of throwing', () => {
  assert.equal(icon('no-such-icon'), '');
  assert.equal(icon(undefined), '');
  assert.equal(hasIcon('trash-2'), true);
  assert.equal(hasIcon('no-such-icon'), false);
});

test('mountIconSprite is a safe no-op outside the browser', () => {
  assert.doesNotThrow(() => mountIconSprite());
});
