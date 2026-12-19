// Security regression tests for public static serving and local binding.
//
// Guards the root cause fixed by server/static.mjs: `express.static('.')`
// used to serve the whole working directory, so `data/*.db`, source, docs and
// backups all returned 200. These tests assert:
//   1. the frontend and every asset it references still load,
//   2. the three databases cannot be retrieved,
//   3. .env, server/orbit source, docs, backups and configs are denied,
//   4. plain, encoded and backslash path traversal cannot escape the allowlist,
//   5. private API authorization (401/403) is unchanged, and /api/orbit/files does not exist for anyone;
//   6. auth, conversation, memory and Orbit endpoints still work (Orbit is open to every session),
//   7. the listen host resolves to loopback by default.
//
// No real credentials or user data are used; every database lives in a temp
// directory that is deleted when the test finishes.
//
// All tests share ONE server (started in `before`, closed in `after`): each
// test only creates uniquely-named accounts/data, so isolation is preserved.
// This also keeps the harness to a single origin and a single teardown, which
// matters on this machine (Windows + Node v24.14.1), where the test process
// can die with a native fault (0xC0000005 / libuv `async.c:76` assertion)
// when many short-lived servers accumulate in one process. That fault is NOT
// specific to this file — the pre-existing server/security.test.mjs reproduced
// it once in six runs with the original code.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createPublicRouter } from './static.mjs';
import { resolveHost, displayHost } from './network.mjs';
import { createAuthService, createAuthStore } from './auth.mjs';
import { createUserDataRouter, createUserDataStore } from './data.mjs';
import { createTaskStore } from '../orbit/store.mjs';
import { createOrbitRouter } from '../orbit/router.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cookieFrom = (setCookie) => String(setCookie || '').match(/whyspace_session=[^;]+/)?.[0] || '';

// Content that must never appear in a response body through the static layer.
const SECRET_MARKERS = ['SQLite format 3', 'createAuthStore', 'createOllamaProvider', 'OPENAI_API_KEY=', 'WHYSPACE_DEV_SECRET='];
const assertNoLeak = (result, endpoint) => {
  assert.notEqual(result.status, 200, `${endpoint} must not be served (got 200)`);
  for (const marker of SECRET_MARKERS) {
    assert.ok(!result.body.includes(marker), `${endpoint} leaked marker "${marker}"`);
  }
};

const startServer = async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'whyspace-static-'));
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
  // Same position as in server.mjs: after the API routes, last middleware.
  app.use(createPublicRouter({ rootDir: projectRoot }));

  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const port = server.address().port;

  const request = async (endpoint, options = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}${endpoint}`, options);
    return {
      status: response.status,
      type: response.headers.get('content-type') || '',
      setCookie: response.headers.get('set-cookie'),
      body: await response.text()
    };
  };

  // Raw request path: fetch()/URL normalise "../" and "%2e%2e" before sending,
  // which would hide traversal attempts from the server. http.request sends the
  // path byte-for-byte so these probes reach Express exactly as an attacker
  // would send them; a connection-level rejection also counts as "not served".
  const rawRequest = (rawPath) => new Promise((resolve) => {
    const probe = http.request({ host: '127.0.0.1', port, path: rawPath, method: 'GET' }, (response) => {
      const chunks = [];
      response.on('data', (chunk) => chunks.push(chunk));
      response.on('end', () => resolve({ status: response.statusCode, body: Buffer.concat(chunks).toString('utf8') }));
    });
    probe.on('error', (error) => resolve({ status: 0, body: String(error?.message || error) }));
    probe.end();
  });

  return {
    request,
    rawRequest,
    close: () => {
      server.close();
      authStore.close();
      dataStore.close();
      orbitStore.close();
      rmSync(dir, { recursive: true, force: true });
    }
  };
};

let ctx = null;
before(async () => { ctx = await startServer(); });
after(async () => { if (ctx) await ctx.close(); });

test('the frontend and every public asset it references still load', async () => {
  const index = await ctx.request('/');
  assert.equal(index.status, 200);
  assert.match(index.type, /text\/html/);
  // index.html must keep its three local references resolvable.
  assert.ok(index.body.includes('assets/css/styles.css'));
  assert.ok(index.body.includes('assets/js/app.js'));
  assert.ok(index.body.includes('node_modules/katex/dist/katex.min.css'));

  assert.equal((await ctx.request('/index.html')).status, 200);

  const css = await ctx.request('/assets/css/styles.css');
  assert.equal(css.status, 200);
  assert.match(css.type, /text\/css/);

  const appJs = await ctx.request('/assets/js/app.js');
  assert.equal(appJs.status, 200);
  assert.ok(appJs.body.includes('ChatController'));

  const icons = await ctx.request('/assets/js/ui/icons.js');
  assert.equal(icons.status, 200);

  const logo = await ctx.request('/assets/images/whyspace-logo.png');
  assert.equal(logo.status, 200);
  assert.match(logo.type, /image\/png/);

  const katexCss = await ctx.request('/node_modules/katex/dist/katex.min.css');
  assert.equal(katexCss.status, 200);

  // chatView.js:1 imports this module directly from node_modules.
  const katexMjs = await ctx.request('/node_modules/katex/dist/katex.mjs');
  assert.equal(katexMjs.status, 200);
  assert.ok(katexMjs.body.includes('renderToString'));

  // No directory listing anywhere.
  assert.notEqual((await ctx.request('/assets/')).status, 200);
  assert.notEqual((await ctx.request('/node_modules/katex/dist/fonts')).status, 200);
});

test('databases, source, .env, docs and backups are not retrievable', async () => {
  const forbidden = [
    '/data/auth.db',
    '/data/user-data.db',
    '/data/orbit.db',
    '/data/orbit.db-wal',
    '/data/auth.db-wal',
    '/data/',
    '/.env',
    '/.env.example',
    '/.env.local',
    '/server.mjs',
    '/server/auth.mjs',
    '/server/static.mjs',
    '/server/data.mjs',
    '/server/',
    '/orbit/store.mjs',
    '/orbit/worker.mjs',
    '/package.json',
    '/package-lock.json',
    '/README.md',
    '/SECURITY.md',
    '/requirements.txt',
    '/docs/PRD.md',
    '/docs/System_Architecture.md',
    '/.backup/auth-isolation-20261025/server.mjs',
    '/.git/config',
    '/assets/'
  ];
  for (const endpoint of forbidden) {
    assertNoLeak(await ctx.request(endpoint), endpoint);
  }
});

test('traversal and alternate encodings cannot escape the public directory', async () => {
  const probes = [
    '/assets/../server.mjs',
    '/assets/../../server.mjs',
    '/assets/js/../../../data/auth.db',
    '/assets/..%2fserver.mjs',
    '/assets%2f..%2fserver.mjs',
    '/assets%2f%2e%2e%2fserver.mjs',
    '/assets/%2e%2e/%2e%2e/server.mjs',
    '/%2e%2e/server.mjs',
    '/%2e%2e%2f%2e%2e%2fserver.mjs',
    '/..%2fdata%2fauth.db',
    '/node_modules/katex/dist/../../../server.mjs',
    '/node_modules/katex/dist/%2e%2e%2f%2e%2e%2f%2e%2e%2fserver.mjs',
    '/node_modules/katex/dist/..%5c..%5c..%5cserver.mjs',
    '/assets/..%5c..%5cserver.mjs',
    '/assets/..%5c..%5cdata%5cauth.db',
    '//server.mjs',
    '/./server.mjs',
    '/server.mjs%00.txt',
    '/data/auth.db%23.png',
    '/assets/js/app.js%2f..%2f..%2f..%2fserver.mjs'
  ];
  for (const probe of probes) {
    assertNoLeak(await ctx.rawRequest(probe), `raw ${probe}`);
  }
});

test('private API routes still enforce authentication and authorization', async () => {
  // The Orbit file capability is gone entirely: /api/orbit/files does not
  // exist, so no identity — anonymous, spoofed, ordinary or developer — can
  // ever get a listing back.
  assert.equal((await ctx.request('/api/orbit/files')).status, 404);
  const anonymousSpoof = await ctx.request('/api/orbit/files', {
    headers: { 'X-Developer-Email': 'developer@example.test', 'X-Whyspace-Role': 'developer' }
  });
  assert.equal(anonymousSpoof.status, 404, 'spoofed headers unlock nothing — the route does not exist');

  // Identity endpoints expose nothing without a real session.
  const anonymousMe = await ctx.request('/api/auth/me');
  assert.equal(anonymousMe.status, 200);
  assert.equal(JSON.parse(anonymousMe.body).user, null, 'no user identity without a session');

  // Authenticated but not a developer: spoofed role headers still change nothing.
  const member = await ctx.request('/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Member', email: 'member@example.test', password: 'safe-password' })
  });
  assert.equal(member.status, 201);
  const memberSpoof = await ctx.request('/api/orbit/files', {
    headers: { Cookie: cookieFrom(member.setCookie), 'X-Developer-Email': 'developer@example.test', 'X-Whyspace-Role': 'developer' }
  });
  assert.equal(memberSpoof.status, 404, 'an ordinary account gets no file listing either');

  // Developer bootstrap stays closed without the configured secret.
  const wrongSecret = await ctx.request('/api/auth/dev-bootstrap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WHYSPACE-DEV-SECRET': 'wrong-secret' },
    body: JSON.stringify({ name: 'Developer', email: 'developer@example.test', password: 'long-developer-password' })
  });
  assert.equal(wrongSecret.status, 403);
});

test('auth, conversation, memory and Orbit endpoints still work', async () => {
  const first = await ctx.request('/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'First', email: 'first@example.test', password: 'safe-password' })
  });
  assert.equal(first.status, 201);
  const cookie = cookieFrom(first.setCookie);

  const me = await ctx.request('/api/auth/me', { headers: { Cookie: cookie } });
  assert.equal(me.status, 200);
  assert.equal(JSON.parse(me.body).user.email, 'first@example.test');

  const conversation = {
    id: '44444444-4444-4444-8444-444444444444',
    title: 'Private thought',
    model: 'test',
    messages: [{ role: 'user', content: 'Private thought' }]
  };
  const created = await ctx.request('/api/data/conversations', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: JSON.stringify(conversation)
  });
  assert.equal(created.status, 201);

  const listed = await ctx.request('/api/data/conversations', { headers: { Cookie: cookie } });
  assert.equal(listed.status, 200);
  assert.equal(JSON.parse(listed.body).conversations.length, 1);

  const memory = await ctx.request('/api/data/memory', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ id: '55555555-5555-4555-8555-555555555555', key: 'preference', value: 'local-first' })
  });
  assert.equal(memory.status, 201);
  const memories = await ctx.request('/api/data/memory', { headers: { Cookie: cookie } });
  assert.equal(JSON.parse(memories.body).memories.length, 1);

  // Another signed-in account must not see that data (ownership intact).
  const second = await ctx.request('/api/auth/signup', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'Second', email: 'second@example.test', password: 'safe-password' })
  });
  const secondCookie = cookieFrom(second.setCookie);
  const secondList = await ctx.request('/api/data/conversations', { headers: { Cookie: secondCookie } });
  assert.deepEqual(JSON.parse(secondList.body).conversations, []);

  // Orbit planning + task creation work for ANY signed-in account — no
  // developer role is required to use Orbit.
  const task = await ctx.request('/api/orbit/tasks', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ goal: 'Summarise the local test corpus.' })
  });
  assert.equal(task.status, 201, `orbit task creation must work (got ${task.status}: ${task.body})`);
  const tasks = await ctx.request('/api/orbit/tasks', { headers: { Cookie: cookie } });
  assert.equal(tasks.status, 200);
  assert.equal(JSON.parse(tasks.body).tasks.length, 1);

  // A second account sees none of it (owner scoping), and no file endpoint
  // exists for anyone — including the developer account.
  const secondTasks = await ctx.request('/api/orbit/tasks', { headers: { Cookie: secondCookie } });
  assert.deepEqual(JSON.parse(secondTasks.body).tasks, []);

  const developer = await ctx.request('/api/auth/dev-bootstrap', {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'X-WHYSPACE-DEV-SECRET': 'test-secret' },
    body: JSON.stringify({ name: 'Developer', email: 'developer@example.test', password: 'long-developer-password' })
  });
  assert.equal(developer.status, 201);
  const devFiles = await ctx.request('/api/orbit/files', { headers: { Cookie: cookieFrom(developer.setCookie) } });
  assert.equal(devFiles.status, 404, 'the project-file endpoint does not exist for developers either');
  const files = await ctx.request('/api/orbit/files', { headers: { Cookie: cookie } });
  assert.equal(files.status, 404, 'the project-file endpoint does not exist for ordinary accounts');
});

test('the listen host is loopback unless explicitly overridden', () => {
  assert.equal(resolveHost({}), '127.0.0.1', 'default binding is loopback only');
  assert.equal(resolveHost({ WHYSPACE_HOST: '' }), '127.0.0.1');
  assert.equal(resolveHost({ WHYSPACE_HOST: '   ' }), '127.0.0.1');
  assert.equal(resolveHost({ WHYSPACE_HOST: '0.0.0.0' }), '0.0.0.0', 'LAN binding stays an explicit opt-in');
  assert.equal(displayHost('127.0.0.1'), 'localhost');
  assert.equal(displayHost('0.0.0.0'), '0.0.0.0');
});





