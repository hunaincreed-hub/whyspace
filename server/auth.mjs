// WHYspace authentication — accounts, sessions, and developer authorization.
//
// Design (no runtime dependencies beyond what the app already ships):
//   - Passwords: scrypt (node:crypto) with a per-user random salt; constant-
//     time comparison on every verification.
//   - Sessions: a 32-byte random token lives ONLY in the client's httpOnly
//     cookie; the database stores its SHA-256 hash, so a database leak never
//     exposes usable session tokens.
//   - Identity: the stable internal user id (uuid) is the primary identity.
//     Email is used ONLY as the login handle and for the developer bootstrap
//     allowlist, which is matched against the STORED email server-side.
//   - Developer role: granted exclusively by the guarded bootstrap endpoint
//     (env secret) or by matching the server-side email allowlist. It is never
//     derived from any client-submitted value — no header, body field, query
//     parameter, localStorage flag, or cookie contents can grant it.
//   - Fail closed: without a resolvable session every protected route denies.
//
// Guest sessions (kind='guest', no user) exist so anonymous chat traffic has
// an explicit, scoped identity for ownership checks (e.g. research status).
// Guests never receive account data.

import { randomBytes, randomUUID, scrypt, timingSafeEqual, createHash } from 'node:crypto';
import express from 'express';
import { DatabaseSync } from 'node:sqlite';
import { createWindowLimiter } from './rateLimit.mjs';

const SCRYPT_KEYLEN = 64;
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;      // account sessions: 30 days
const GUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;          // guest sessions: 7 days
const COOKIE_NAME = 'whyspace_session';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const scryptAsync = (password, salt) => new Promise((resolve, reject) => {
  scrypt(String(password), salt, SCRYPT_KEYLEN, (error, derived) => {
    if (error) reject(error);
    else resolve(derived);
  });
});

export const hashPassword = async (password, salt = randomBytes(16).toString('hex')) => ({
  salt,
  hash: (await scryptAsync(password, salt)).toString('hex')
});

export const verifyPassword = async (password, salt, expectedHash) => {
  if (!salt || !expectedHash) return false;
  try {
    const actual = await scryptAsync(password, salt);
    const expected = Buffer.from(String(expectedHash), 'hex');
    return actual.length === expected.length && timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
};

// Constant-time string comparison for secrets (bootstrap header).
export const timingSafeEqualString = (a, b) => {
  const left = createHash('sha256').update(String(a || '')).digest();
  const right = createHash('sha256').update(String(b || '')).digest();
  return timingSafeEqual(left, right);
};

const sha256 = (value) => createHash('sha256').update(String(value)).digest('hex');

export const parseCookies = (header) => {
  const out = {};
  for (const part of String(header || '').split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    const key = part.slice(0, index).trim();
    if (!key) continue;
    out[key] = decodeURIComponent(part.slice(index + 1).trim());
  }
  return out;
};

// --- Store ------------------------------------------------------------------

export const createAuthStore = ({ dbPath }) => {
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL COLLATE NOCASE UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      salt TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'member',
      created_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT,
      kind TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
  `);

  const statements = {
    insertUser: db.prepare('INSERT INTO users (id, email, name, password_hash, salt, role, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'),
    findByEmail: db.prepare('SELECT * FROM users WHERE email = ? COLLATE NOCASE'),
    findById: db.prepare('SELECT * FROM users WHERE id = ?'),
    insertSession: db.prepare('INSERT INTO sessions (token_hash, user_id, kind, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'),
    findSession: db.prepare('SELECT * FROM sessions WHERE token_hash = ?'),
    deleteSession: db.prepare('DELETE FROM sessions WHERE token_hash = ?'),
    deleteSessionsForUser: db.prepare('DELETE FROM sessions WHERE user_id = ?'),
    purgeExpired: db.prepare('DELETE FROM sessions WHERE expires_at <= ?')
  };

  const now = () => Date.now();

  const store = {
    dbPath,

    createUser({ email, name, password, role = 'member' }) {
      const id = randomUUID();
      const ts = now();
      // hashPassword is async; createUser is called through async wrappers
      // that pre-hash. This synchronous path is intentionally not used.
      throw new Error('Use createAuthStore().createUserAsync.');
      // eslint-disable-next-line no-unreachable
      return id;
    },

    userFromRow(row) {
      if (!row) return null;
      return {
        id: row.id,
        email: row.email,
        name: row.name,
        role: row.role,
        createdAt: row.created_at,
        passwordHash: row.password_hash,
        salt: row.salt
      };
    },

    async createUserAsync({ email, name, password, role = 'member' }) {
      const { salt, hash } = await hashPassword(password);
      const id = randomUUID();
      statements.insertUser.run(id, String(email).trim(), String(name).trim(), hash, salt, role, now());
      return store.userFromRow(statements.findById.get(id));
    },

    findByEmail(email) {
      return store.userFromRow(statements.findByEmail.get(String(email || '').trim()));
    },

    findById(id) {
      return store.userFromRow(statements.findById.get(String(id || '')));
    },

    createSession({ userId = null, kind = 'account', ttlMs = SESSION_TTL_MS }) {
      const token = randomBytes(32).toString('base64url');
      const ts = now();
      statements.insertSession.run(sha256(token), userId, kind, ts, ts + ttlMs);
      return token;
    },

    getSession(token) {
      if (!token) return null;
      const row = statements.findSession.get(sha256(token));
      if (!row) return null;
      if (row.expires_at <= now()) {
        statements.deleteSession.run(row.token_hash);
        return null;
      }
      return { tokenHash: row.token_hash, userId: row.user_id, kind: row.kind, expiresAt: row.expires_at };
    },

    destroySession(token) {
      if (!token) return false;
      return statements.deleteSession.run(sha256(token)).changes > 0;
    },

    destroyUserSessions(userId) {
      return statements.deleteSessionsForUser.run(String(userId)).changes;
    },

    // Housekeeping: drop expired rows probabilistically (called from middleware).
    purgeExpired() {
      statements.purgeExpired.run(now());
    },

    close() {
      db.close();
    }
  };

  return store;
};

// --- Service ----------------------------------------------------------------

export const createAuthService = ({
  store,
  devEmails = [],
  devSecret = '',
  trustProxyHeader = false
}) => {
  const devEmailSet = new Set(devEmails.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean));
  const authLimit = createWindowLimiter({ limit: 20, windowMs: 10 * 60 * 1000 });

  const publicUser = (user) => ({
    id: user.id,
    email: user.email,
    name: user.name,
    isDeveloper: isDeveloper(user),
    createdAt: user.createdAt
  });

  function isDeveloper(user) {
    if (!user) return false;
    return user.role === 'developer';
    // Server-side allowlist matched against the STORED email — never a
    // client-submitted value. Signup refuses these addresses so they cannot
    // be squatted before the bootstrap runs.
    return devEmailSet.has(String(user.email || '').toLowerCase());
  }

  const setSessionCookie = (request, response, token, ttlMs) => {
    const secure = request.secure || String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    response.append('Set-Cookie', [
      `${COOKIE_NAME}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${Math.floor(ttlMs / 1000)}`,
      ...(secure ? ['Secure'] : [])
    ].join('; '));
  };

  const clearSessionCookie = (request, response) => {
    const secure = request.secure || String(request.headers['x-forwarded-proto'] || '').split(',')[0].trim() === 'https';
    response.append('Set-Cookie', `${COOKIE_NAME}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure ? '; Secure' : ''}`);
  };

  // Attach request.auth for every request. Never throws; fails closed to
  // 'anonymous' when anything about the session cannot be verified.
  const middleware = (request, response, next) => {
    request.auth = { kind: 'anonymous', user: null, isDeveloper: false, ownerKey: null };

    // Lightweight CSRF defence for state-changing API requests: reject a
    // cross-origin POST/PUT/PATCH/DELETE when the browser sends an Origin.
    const method = String(request.method || 'GET').toUpperCase();
    if (['POST', 'PUT', 'PATCH', 'DELETE'].includes(method) && request.originalUrl.startsWith('/api/')) {
      const origin = request.headers.origin;
      if (origin) {
        try {
          if (new URL(origin).host !== request.headers.host) {
            return response.status(403).json({ error: 'Cross-origin request rejected.' });
          }
        } catch {
          return response.status(403).json({ error: 'Cross-origin request rejected.' });
        }
      }
    }

    const token = parseCookies(request.headers.cookie)[COOKIE_NAME];
    const session = store.getSession(token);
    if (session && session.kind === 'account' && session.userId) {
      const user = store.findById(session.userId);
      if (user) {
        request.auth = {
          kind: 'account',
          user,
          isDeveloper: isDeveloper(user),
          ownerKey: `u:${user.id}`,
          token
        };
      } else {
        // Session points at a deleted user: invalidate immediately.
        store.destroySession(token);
        clearSessionCookie(request, response);
      }
    } else if (session && session.kind === 'guest') {
      request.auth = { kind: 'guest', user: null, isDeveloper: false, ownerKey: `g:${session.tokenHash.slice(0, 24)}`, token };
    }

    // Cheap housekeeping so guest rows cannot grow without bound.
    if (Math.random() < 0.02) {
      try { store.purgeExpired(); } catch { /* non-fatal */ }
    }
    next();
  };

  // Ensure the request carries an owner identity (account or guest), issuing a
  // guest cookie when the visitor has none. Used by endpoints that record
  // per-visitor server state (research status).
  const ensureGuest = (request, response) => {
    if (request.auth?.kind === 'account' || request.auth?.kind === 'guest') return request.auth.ownerKey;
    const token = store.createSession({ userId: null, kind: 'guest', ttlMs: GUEST_TTL_MS });
    setSessionCookie(request, response, token, GUEST_TTL_MS);
    const session = store.getSession(token);
    request.auth = { kind: 'guest', user: null, isDeveloper: false, ownerKey: `g:${session.tokenHash.slice(0, 24)}`, token };
    return request.auth.ownerKey;
  };

  const startAccountSession = (request, response, user) => {
    const token = store.createSession({ userId: user.id, kind: 'account', ttlMs: SESSION_TTL_MS });
    setSessionCookie(request, response, token, SESSION_TTL_MS);
    return token;
  };

  const requireDeveloper = (request, response, next) => {
    if (request.auth?.kind === 'anonymous') {
      return response.status(401).json({ error: 'Sign in with a developer account to access this resource.' });
    }
    if (!request.auth?.isDeveloper || !request.auth.user?.id) {
      return response.status(403).json({ error: 'Developer access is required for this resource.' });
    }
    return next();
  };

  const routes = () => {
    const router = express.Router();

    const limited = (request, response) => {
      const allowance = authLimit(request.ip || request.socket.remoteAddress || 'unknown');
      if (!allowance.allowed) {
        response.set('Retry-After', String(allowance.retryAfterSeconds));
        response.status(429).json({ error: 'Too many attempts. Please wait a moment and try again.' });
        return false;
      }
      return true;
    };

    router.get('/me', (request, response) => {
      const auth = request.auth || { kind: 'anonymous' };
      return response.json({
        user: auth.kind === 'account' && auth.user ? publicUser(auth.user) : null,
        guest: auth.kind === 'guest',
        storageKey: auth.ownerKey || null
      });
    });

    router.post('/signup', async (request, response) => {
      if (!limited(request, response)) return undefined;
      const email = String(request.body?.email || '').trim().toLowerCase();
      const password = String(request.body?.password || '');
      const name = String(request.body?.name || '').trim();
      if (!EMAIL_PATTERN.test(email) || email.length > 254) {
        return response.status(400).json({ error: 'Enter a valid email address.' });
      }
      if (password.length < 8 || password.length > 200) {
        return response.status(400).json({ error: 'Choose a password of at least 8 characters.' });
      }
      if (!name || name.length > 80) {
        return response.status(400).json({ error: 'Enter your name (up to 80 characters).' });
      }
      if (devEmailSet.has(email)) {
        // Reserved for the guarded bootstrap — otherwise the developer address
        // could be squatted and inherit the allowlist grant.
        return response.status(403).json({ error: 'This address cannot be registered here. Use the developer bootstrap flow documented in SECURITY.md.' });
      }
      try {
        const user = await store.createUserAsync({ email, name, password, role: 'member' });
        startAccountSession(request, response, user);
        return response.status(201).json({ user: publicUser(user) });
      } catch (error) {
        if (/UNIQUE/i.test(String(error?.message))) {
          return response.status(409).json({ error: 'An account with this email already exists. Sign in instead.' });
        }
        console.error('Signup error:', error?.message || error);
        return response.status(500).json({ error: 'Could not create the account. Please try again.' });
      }
    });

    router.post('/login', async (request, response) => {
      if (!limited(request, response)) return undefined;
      const email = String(request.body?.email || '').trim().toLowerCase();
      const password = String(request.body?.password || '');
      const user = email ? store.findByEmail(email) : null;
      const ok = user
        ? await verifyPassword(password, user.salt, user.passwordHash)
        : await verifyPassword(password, 'deadbeef'.repeat(4), sha256('no-such-user'));
      if (!user || !ok) {
        return response.status(401).json({ error: 'Email or password is incorrect.' });
      }
      startAccountSession(request, response, user);
      return response.json({ user: publicUser(user) });
    });

    router.post('/logout', (request, response) => {
      const token = parseCookies(request.headers.cookie)[COOKIE_NAME];
      if (token) store.destroySession(token);
      clearSessionCookie(request, response);
      return response.json({ ok: true });
    });

    // Explicit guest session (scoped identity for anonymous chat traffic).
    router.post('/guest', (request, response) => {
      if (request.auth?.kind === 'account') {
        return response.json({ guest: false, account: true });
      }
      if (request.auth?.kind === 'guest') return response.json({ guest: true, account: false });
      const token = store.createSession({ userId: null, kind: 'guest', ttlMs: GUEST_TTL_MS });
      setSessionCookie(request, response, token, GUEST_TTL_MS);
      return response.json({ guest: true, account: false });
    });

    // Developer bootstrap — the ONLY way the 'developer' role is created.
    // Guarded by WHYSPACE_DEV_SECRET (server-side); fails closed without it.
    // Intentionally absent from the UI; invoked once per deployment (SECURITY.md).
    router.post('/dev-bootstrap', async (request, response) => {
      if (!limited(request, response)) return undefined;
      if (!devSecret) {
        return response.status(403).json({ error: 'Developer bootstrap is not enabled on this deployment.' });
      }
      const provided = String(request.headers['x-whyspace-dev-secret'] || '');
      if (!provided || !timingSafeEqualString(provided, devSecret)) {
        return response.status(403).json({ error: 'Developer bootstrap is not enabled on this deployment.' });
      }
      const configured = devEmails.map((email) => String(email || '').trim().toLowerCase()).filter(Boolean);
      if (!configured.length) {
        return response.status(403).json({ error: 'No developer email is configured (WHYSPACE_DEV_EMAIL).' });
      }
      const email = String(request.body?.email || '').trim().toLowerCase() || configured[0];
      if (!devEmailSet.has(email)) {
        return response.status(400).json({ error: 'That address is not in the configured developer allowlist.' });
      }
      if (store.findByEmail(email)) {
        return response.status(409).json({ error: 'An account already exists for the developer address.' });
      }
      const password = String(request.body?.password || '');
      if (password.length < 10 || password.length > 200) {
        return response.status(400).json({ error: 'Choose a developer password of at least 10 characters.' });
      }
      const name = String(request.body?.name || '').trim() || 'Developer';
      try {
        const user = await store.createUserAsync({ email, name, password, role: 'developer' });
        startAccountSession(request, response, user);
        return response.status(201).json({ user: publicUser(user), note: 'Developer account created. Store your password in a password manager — it cannot be recovered by the server.' });
      } catch (error) {
        if (/UNIQUE/i.test(String(error?.message))) {
          return response.status(409).json({ error: 'An account already exists for the developer address.' });
        }
        console.error('Developer bootstrap error:', error?.message || error);
        return response.status(500).json({ error: 'Could not create the developer account.' });
      }
    });

    return router;
  };

  return {
    store,
    middleware,
    routes,
    ensureGuest,
    startAccountSession,
    clearSessionCookie,
    setSessionCookie,
    isDeveloper,
    requireDeveloper,
    publicUser,
    cookieName: COOKIE_NAME
  };
};
