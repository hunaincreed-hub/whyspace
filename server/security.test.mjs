import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createAuthService, createAuthStore } from './auth.mjs';
import { createUserDataRouter, createUserDataStore } from './data.mjs';
import { createTaskStore } from '../orbit/store.mjs';
import { createOrbitRouter } from '../orbit/router.mjs';

const cookieFrom = (response) => response.headers.get('set-cookie')?.match(/whyspace_session=[^;]+/)?.[0] || '';
const conversation = (id, content = 'Private thought') => ({
  id,
  title: 'Private thought',
  model: 'test',
  messages: [{ role: 'user', content }]
});

const startServer = async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-security-'));
  const authStore = createAuthStore({ dbPath: path.join(dir, 'auth.db') });
  const auth = createAuthService({ store: authStore, devEmails: ['developer@example.test'], devSecret: 'test-secret' });
  const dataStore = createUserDataStore({ dbPath: path.join(dir, 'data.db') });
  const orbitStore = createTaskStore({ dbPath: path.join(dir, 'orbit.db') });
  const app = express();
  app.use(express.json());
  app.use(auth.middleware);
  app.use('/api/auth', auth.routes());
  app.use('/api/data', createUserDataRouter({ store: dataStore, ensureOwner: auth.ensureGuest }));
  app.use('/api/orbit', createOrbitRouter({
    store: orbitStore,
    generate: async () => ({ text: '{"queries":["test query"],"steps":["Search","Report"]}' }),
    ensureOwner: auth.ensureGuest
  }));
  const server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const request = (endpoint, options = {}) => fetch(`${base}${endpoint}`, options);
  return {
    request,
    close: () => {
      server.close();
      authStore.close();
      dataStore.close();
      orbitStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
};

test('Orbit needs no developer account, and exposes no file capability to anyone', async () => {
  const ctx = await startServer();
  try {
    // Anonymous visitor: the guest fallback resolves an identity on first
    // contact, so Orbit works with no account at all.
    const guestFirst = await ctx.request('/api/orbit/tasks');
    assert.equal(guestFirst.status, 200);
    const guestCookie = cookieFrom(guestFirst);
    assert.ok(guestCookie, 'a guest session cookie is issued');
    assert.deepEqual((await guestFirst.json()).tasks, []);

    // An ordinary account (no developer role) can create a task.
    const member = await ctx.request('/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Member', email: 'member@example.test', password: 'safe-password' })
    });
    assert.equal(member.status, 201);
    const memberCookie = cookieFrom(member);
    const created = await ctx.request('/api/orbit/tasks', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: memberCookie },
      body: JSON.stringify({ goal: 'A perfectly valid research goal' })
    });
    assert.equal(created.status, 201);
    const memberTaskId = (await created.json()).task.id;

    // Spoofed developer headers grant nothing: /api/orbit/files does not exist.
    const spoofed = await ctx.request('/api/orbit/files', {
      headers: { Cookie: memberCookie, 'X-Developer-Email': 'developer@example.test', 'X-Whyspace-Role': 'developer' }
    });
    assert.equal(spoofed.status, 404);

    // A real developer account gets the same 404 — the capability is gone
    // for every identity, not merely hidden from ordinary users.
    const developer = await ctx.request('/api/auth/dev-bootstrap', {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WHYSPACE-DEV-SECRET': 'test-secret' },
      body: JSON.stringify({ name: 'Developer', email: 'developer@example.test', password: 'long-developer-password' })
    });
    assert.equal(developer.status, 201);
    const files = await ctx.request('/api/orbit/files', { headers: { Cookie: cookieFrom(developer) } });
    assert.equal(files.status, 404);

    // Owner scoping: tasks are private to their owner across identities.
    const guestList = await ctx.request('/api/orbit/tasks', { headers: { Cookie: guestCookie } });
    assert.deepEqual((await guestList.json()).tasks, [], 'the guest never sees the member task');
    const cross = await ctx.request(`/api/orbit/tasks/${memberTaskId}`, { headers: { Cookie: guestCookie } });
    assert.equal(cross.status, 404);
  } finally {
    ctx.close();
  }
});

test('conversation and memory reads, updates, and deletes are owner-scoped', async () => {
  const ctx = await startServer();
  try {
    const first = await ctx.request('/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'First', email: 'first@example.test', password: 'safe-password' })
    });
    const second = await ctx.request('/api/auth/signup', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'Second', email: 'second@example.test', password: 'safe-password' })
    });
    const firstCookie = cookieFrom(first);
    const secondCookie = cookieFrom(second);
    const id = '11111111-1111-4111-8111-111111111111';
    const memoryId = '22222222-2222-4222-8222-222222222222';
    assert.equal((await ctx.request('/api/data/conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: firstCookie }, body: JSON.stringify(conversation(id))
    })).status, 201);
    assert.equal((await ctx.request('/api/data/memory', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: firstCookie }, body: JSON.stringify({ id: memoryId, key: 'private', value: 'first only' })
    })).status, 201);

    const secondConversations = await ctx.request('/api/data/conversations', { headers: { Cookie: secondCookie } });
    assert.deepEqual((await secondConversations.json()).conversations, []);
    const secondMemory = await ctx.request('/api/data/memory', { headers: { Cookie: secondCookie } });
    assert.deepEqual((await secondMemory.json()).memories, []);
    assert.equal((await ctx.request(`/api/data/conversations/${id}`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json', Cookie: secondCookie }, body: JSON.stringify(conversation(id, 'stolen'))
    })).status, 404);
    assert.equal((await ctx.request(`/api/data/conversations/${id}`, { method: 'DELETE', headers: { Cookie: secondCookie } })).status, 404);
    assert.equal((await ctx.request(`/api/data/memory/${memoryId}`, { method: 'DELETE', headers: { Cookie: secondCookie } })).status, 404);
  } finally {
    ctx.close();
  }
});

test('guest sessions do not share saved conversations after logout', async () => {
  const ctx = await startServer();
  try {
    const id = '33333333-3333-4333-8333-333333333333';
    const created = await ctx.request('/api/data/conversations', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(conversation(id, 'guest private'))
    });
    const guestCookie = cookieFrom(created);
    assert.equal(created.status, 201);
    assert.equal((await ctx.request('/api/auth/logout', { method: 'POST', headers: { Cookie: guestCookie } })).status, 200);
    const freshGuest = await ctx.request('/api/data/conversations');
    assert.equal(freshGuest.status, 200);
    assert.deepEqual((await freshGuest.json()).conversations, []);
  } finally {
    ctx.close();
  }
});
