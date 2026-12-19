// WHYspace session persistence (Phase 2C, Task 2 / verification item 3).
//
// The ONLY client state is the httpOnly session cookie; the database stores
// the token's SHA-256 hash. A normal server restart reopens the same
// database file — these tests prove that:
//   * the same cookie resolves to the SAME ownerKey after a full reopen
//     (guest identity is persisted, not per-process),
//   * the cookie is issued with the attributes that make it survive
//     (Path, HttpOnly, SameSite, Max-Age),
//   * expired sessions fail closed to anonymous after the reopen,
//     and logout (destroySession) still denies the old cookie.
// No HTTP server, no real data/ directory: a temp database only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuthStore, createAuthService } from './auth.mjs';

const COOKIE_NAME = 'whyspace_session';

const makeRequest = (headers = {}) => ({
  method: 'GET',
  originalUrl: '/api/studio/jobs',
  headers
});

const makeResponse = () => {
  const cookies = [];
  return {
    cookies,
    append: (name, value) => { if (name === 'Set-Cookie') cookies.push(value); },
    status() { return this; },
    json() { return this; }
  };
};

// Pull the raw session token out of the Set-Cookie header the server issued.
const tokenFrom = (response) => {
  const header = response.cookies.find((value) => value.startsWith(`${COOKIE_NAME}=`));
  assert.ok(header, 'a session cookie was issued');
  const pair = header.slice(header.indexOf('=') + 1).split(';')[0];
  return decodeURIComponent(pair);
};

const cookieHeaderFrom = (response) => `${COOKIE_NAME}=${tokenFrom(response)}`;

// Run the real middleware and capture the identity it attaches.
const identify = (auth, headers) => {
  const request = makeRequest(headers);
  let attached = null;
  auth.middleware(request, makeResponse(), () => { attached = request.auth; });
  return attached;
};

test('a guest session survives a full restart: same cookie → same ownerKey', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-auth-'));
  const dbPath = path.join(dir, 'auth.db');
  try {
    // --- first server lifetime: mint a guest identity exactly like the app does ---
    const storeA = createAuthStore({ dbPath });
    const authA = createAuthService({ store: storeA });
    const mint = makeResponse();
    const ownerBefore = authA.ensureGuest(makeRequest(), mint);
    assert.match(ownerBefore, /^g:[0-9a-f]{24}$/, 'a real guest ownerKey');

    // The cookie carries the attributes that make persistence possible.
    const header = mint.cookies.find((value) => value.startsWith(`${COOKIE_NAME}=`));
    assert.ok(header, 'ensureGuest issues a cookie');
    assert.match(header, /;\s*Path=\//, 'scoped to the whole site');
    assert.match(header, /;\s*HttpOnly/, 'never readable from JavaScript');
    assert.match(header, /;\s*SameSite=Lax/, 'cross-site sends are limited');
    assert.match(header, /;\s*Max-Age=604800/, 'a 7-day Max-Age, not a session cookie');
    const cookie = cookieHeaderFrom(mint);
    storeA.close(); // ← the restart: process state (the store handle) is gone

    // --- second server lifetime: a brand-new store over the SAME database file ---
    const storeB = createAuthStore({ dbPath });
    const authB = createAuthService({ store: storeB });
    const after = identify(authB, { cookie });
    assert.equal(after.kind, 'guest', 'the cookie still resolves after the restart');
    assert.equal(after.ownerKey, ownerBefore, 'guest identity is IDENTICAL across the restart');
    storeB.close();

    // --- logout in one lifetime must not leave a usable identity behind ---
    const storeC = createAuthStore({ dbPath });
    const authC = createAuthService({ store: storeC });
    assert.ok(storeC.destroySession(tokenFrom(mint)), 'the session row is deleted');
    const denied = identify(authC, { cookie });
    assert.equal(denied.kind, 'anonymous', 'a destroyed session grants nothing');
    assert.equal(denied.ownerKey, null);
    storeC.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an expired guest session fails closed to anonymous after a restart', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-auth-'));
  const dbPath = path.join(dir, 'auth.db');
  try {
    const storeA = createAuthStore({ dbPath });
    // An already-expired row (as if the 7-day TTL had passed).
    const expiredToken = storeA.createSession({ userId: null, kind: 'guest', ttlMs: -1_000 });
    storeA.close();

    const storeB = createAuthStore({ dbPath });
    const authB = createAuthService({ store: storeB });
    const identity = identify(authB, { cookie: `${COOKIE_NAME}=${encodeURIComponent(expiredToken)}` });
    assert.equal(identity.kind, 'anonymous', 'expiry is enforced, never silently renewed');
    assert.equal(identity.ownerKey, null, 'no identity, no job access');
    // The expired row is gone on the next look — no zombie sessions.
    assert.equal(storeB.getSession(expiredToken), null);
    storeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an account session also survives a restart and keeps its account ownerKey', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-auth-'));
  const dbPath = path.join(dir, 'auth.db');
  try {
    const storeA = createAuthStore({ dbPath });
    const user = await storeA.createUserAsync({
      email: 'persist@example.test',
      name: 'Persist',
      password: 'correct horse battery staple',
      role: 'member'
    });
    const token = storeA.createSession({ userId: user.id, kind: 'account', ttlMs: 60_000 });
    storeA.close();

    const storeB = createAuthStore({ dbPath });
    const authB = createAuthService({ store: storeB });
    const identity = identify(authB, { cookie: `${COOKIE_NAME}=${encodeURIComponent(token)}` });
    assert.equal(identity.kind, 'account');
    assert.equal(identity.ownerKey, `u:${user.id}`, 'the account ownerKey is stable across the restart');
    storeB.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
