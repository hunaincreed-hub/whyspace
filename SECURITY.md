# WHYspace access model

## Accounts and sessions

WHYspace uses local accounts backed by SQLite. Passwords are salted scrypt hashes. The browser receives only an `HttpOnly`, `SameSite=Lax` session cookie; the database stores a hash of the session token. Account IDs, not submitted email addresses, own data.

Anonymous visitors receive a separate guest session cookie. Guest conversations are isolated by that server-issued session and are not visible after the guest logs out or the cookie expires.

## Developer access

The reserved developer account and its bootstrap remain available: configure `WHYSPACE_DEV_EMAILS` and a long random `WHYSPACE_DEV_SECRET` only in server environment configuration, and create the reserved account once with `POST /api/auth/dev-bootstrap`, passing the configured secret in `X-WHYSPACE-DEV-SECRET`; this endpoint is intentionally not exposed in the UI.

Do not put either setting in frontend bundles, source control, or hosting variables readable by untrusted users. The allowlist is a bootstrap mechanism; authorization uses the authenticated account's immutable internal ID and server-side developer flag.

## Orbit access

Orbit is open to every session — anonymous guests and ordinary accounts alike — and requires no developer account. Every Orbit task is owner-scoped to the account or guest session that created it; list, read, start, and cancel all include that owner key, so no visitor can see another visitor's research tasks.

Orbit performs web research only. There is no project-file capability anywhere in the product: the file picker was removed from the interface, and the server exposes no endpoint that lists, reads, or attaches files. `/api/orbit/files` does not exist — it returns 404 for every caller, including developer sessions and requests with spoofed role headers — and a `files` field in a task request body is ignored without being read. The executor's prompt and evidence builder contain no project-file handling. WHYspace source files, environment variables, and secrets are therefore never reachable through Orbit.

## Data isolation

Conversations and saved-memory APIs derive their owner key from the verified account or guest session. Every list, read, update, and delete query includes that owner key. Orbit tasks are additionally owned by the account or guest session that created them. Browser-local theme and provider preferences are namespaced to the current server-derived session identity and the page reloads after sign-in or sign-out.

## Deployment limits

The application exposes no project-file capability, so Orbit cannot read the deployment root at all. Continue to keep persistent `WHYSPACE_DATA_DIR` outside the served directory anyway: the static layer denies `data/*.db`, `.env`, source, docs, and backups from public serving, and that defence should not be the only one.

This repository's local account system does not provide email verification, password reset, SSO, MFA, or account recovery. Add those controls and HTTPS at the reverse proxy before a public internet deployment.
