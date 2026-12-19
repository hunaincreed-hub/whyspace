# WHYspace

WHYspace is a local-first AI workspace: a small, self-hosted application that
combines a chat assistant with **web research (Orbit)**, **Creator Studio**
image/document generation, **persistent memory**, and **local accounts** — all
running on your own machine with the AI provider of your choice.

The vision is simple: your conversations, your research, and your data stay on
your machine. Cloud providers are optional and interchangeable; the default
configuration needs no API key at all.

> **Status:** v1.0.0 — a working personal application, **not** a
> production-hardened service. See [Limitations](#limitations-and-development-status).

---

## Features

| Feature | What it does | Status |
|---|---|---|
| **Chat** | Multi-turn assistant with Markdown, KaTeX math, source cards, context budgeting and a provider picker | Implemented, live-verified (Ollama default) |
| **Web search** | Automatic + explicit Tavily search with normalized source cards; never answers without evidence | Implemented, live-verified |
| **Accounts** | Local signup/login, guest sessions, owner-scoped data | Implemented, live-verified |
| **Memory** | Silent automatic capture of durable facts + explicit "Remember this"; cross-conversation retrieval | Implemented, tested |
| **Orbit (research agent)** | Goal → plan → background research run → cited report, with live progress | Implemented, live-verified |
| **Creator Studio** | Async generation jobs: images (OpenAI / Cloudflare) and documents (PDF / PPTX) | Implemented, tested — **not** live-verified in this audit |
| **Theme & navigation** | Light/dark styling, view navigation, notifications, model selector | Implemented, live-verified |

**Not implemented:** video generation (the contract accepts a `video` job kind,
but **zero video providers are registered** — submitting one fails honestly
with the missing-credential message), email verification, password reset, SSO,
MFA, and account recovery.

---

## Technology stack

- **Runtime:** Node.js **≥ 22.5** (the app uses the built-in `node:sqlite`
  module, which is unavailable in older versions)
- **Backend:** Express4 (`server.mjs` + `server/`, `orbit/`, `studio/`)
- **Storage:** SQLite via `node:sqlite` — four databases under `data/`
  (auth, user data, orbit, studio), WAL mode
- **Frontend:** vanilla ES modules, no build step, no bundler
  (`index.html` + `assets/`)
- **AI providers:** Ollama (default, local), Gemini, Groq, OpenAI, OpenRouter
- **Search:** Tavily REST API
- **Rendering:** KaTeX (math), inlined Lucide icons (ISC licence)

---

## Requirements

1. **Node.js 22.5 or newer** — verify with `node --version`
2. **Ollama** (for the default local provider) — <https://ollama.com/download>
3. Optional cloud keys — only for the providers you want to use:
   - `TAVILY_API_KEY` for web search and **all Orbit research** (free tier at <https://app.tavily.com/>)
   - `GEMINI_API_KEY`, `GROQ_API_KEY`, `OPENAI_API_KEY`, or `OPENROUTER_API_KEY` for cloud chat
   - `OPENAI_API_KEY` / Cloudflare Workers AI credentials for Creator Studio image jobs

---

## Installation

```bash
git clone https://github.com/hunaincreed-hub/whyspace.git
cd whyspace
npm install
cp .env.example .env        # then edit as needed
ollama pull qwen2.5:3b      # default model, once
npm start                   # http://localhost:3000
```

`npm start` prints the configured providers and their health at boot, plus the
exact `ollama pull` command if the configured model is missing. Models are
never downloaded automatically.

---

## Configuration (`.env`)

Copy `.env.example` to `.env` and adjust. **`.env` is gitignored — never commit
it.** `.env.example` documents every variable the code reads, with safe
defaults and placeholders.

Quick reference:

| Group | Variables | Needed for |
|---|---|---|
| Server | `PORT`, `WHYSPACE_DATA_DIR` | always (defaults work) |
| Chat | `AI_PROVIDER`, `AI_MODEL`, `AI_TIMEOUT_MS` | always (defaults to `ollama`) |
| Ollama | `OLLAMA_BASE_URL`, `OLLAMA_MODEL`, `OLLAMA_NUM_CTX`, `OLLAMA_NUM_PREDICT`, `OLLAMA_KEEP_ALIVE`, `OLLAMA_TIMEOUT_MS`, `OLLAMA_STARTUP_TIMEOUT_MS` | default local chat |
| Gemini / Groq / OpenAI / OpenRouter | `*_API_KEY`, `GEMINI_MODEL`, `GROQ_MODEL` | optional cloud chat |
| Tavily | `TAVILY_API_KEY` | web search + Orbit research |
| Orbit | `ORBIT_DB`, `ORBIT_WORKER`, `ORBIT_POLL_MS`, `ORBIT_FETCH*`, `ORBIT_AI_TIMEOUT_MS` | research agent tuning |
| Studio | `STUDIO_GENERATION_TIMEOUT_MS`, `CF_ACCOUNT_ID`, `CF_WORKERS_AI_API_TOKEN` | generation jobs |
| Auth | `WHYSPACE_DEV_EMAILS`, `WHYSPACE_DEV_SECRET` | developer bootstrap only (fail closed when empty) |

---

## Commands

| Command | Effect |
|---|---|
| `npm start` | run the server (default port 3000) |
| `npm run dev` | run with automatic restart on file changes (`node --watch`) |
| `npm test` | run the full `node --test` suite |

There is **no build step** — the frontend is served as-is.

---

## AI providers and quota limits

`AI_PROVIDER=ollama` is the default and needs no key: Ollama serves
`/api/chat` locally with **real token streaming** (text appears as it is
generated), an 8192-token context and 512 generated tokens per request by
default, keeping the model loaded for 10 minutes between requests.

Cloud providers are used **only** when explicitly selected and configured.
**Availability is never guaranteed:** upstream services rate-limit and quota
gates apply. In live use this project has observed `429 rate_limit_exceeded`
from Groq, `429 RESOURCE_EXHAUSTED` from Gemini, and `504` timeouts — the app
surfaces these honestly and falls back where a fallback exists, but a chat
request can fail when every configured provider is throttled. Do not treat any
provider as always available.

Health endpoints: `GET /api/ai/health`, `GET /api/web-search/health`.

---

## Orbit — the research agent

Orbit turns a research goal into a background task:

1. **Propose plan** — the planner returns queries and steps (or answers
   directly when no research is needed).
2. **Start research** — a background worker claims the task, searches the web
   (Tavily), retrieves and validates evidence, and writes a cited report.
3. **Watch progress** — six event-derived stages; the "Researching your
   question…" panel appears **only while a task is queued or running**.

Design facts:

- **Open to everyone** — guests and ordinary accounts, no developer account.
- **Owner-scoped** — every task is bound to the session/account that created
  it; list/read/start/cancel all enforce it.
- **No file capability** — there is no file picker, no `/api/orbit/files`
  (404 for everyone), and a `files` body field is ignored. Orbit does web
  research only and can never read your files, `.env`, or source code.
- **Batched streaming, not token-level streaming** — the model's output is
  buffered and flushed into bounded progress events (default: every 400 ms or
  1200 characters, rows capped at 3000 characters) that the browser re-renders
  as the draft grows. This is deliberate: one transport, resumable after a
  refresh, no per-token event rows. It is **not** per-token streaming.
- Reports are validated for citation support; unsupported claims are labelled
  honestly instead of being silently asserted.

---

## Creator Studio

Creator Studio submits **asynchronous generation jobs**
(`queued → processing → completed | failed | cancelled`) with real output
bytes written to disk before any job reports success.

Implemented today:

- **Image generation** — OpenAI (`gpt-image-1-mini`) and Cloudflare Workers
  AI (`flux-1-schnell`) adapters; the credential is resolved at submit time
  *and* run time, so a missing key is an honest `409`, never a silent swap.
- **Document generation** — PDF and PPTX output rendered locally (no external
  service).
- Two-phase cancellation, timeouts that abort the provider call, restart
  recovery for interrupted jobs, and de-duplicated double-clicks.

Known limitations:

- **Video is not operational.** The contract defines a `video` job kind, but
  `video` has **zero registered providers** in this build; video jobs cannot
  succeed.
- Studio generation was **not live-verified in this audit** — it is covered by
  its test suite (`studio/*.test.mjs`), not by an end-to-end run against a
  paid provider.

---

## Authentication and memory

- **Local accounts** with salted scrypt password hashes; sessions are
  `HttpOnly`, `SameSite=Lax` cookies, and only a hash of the token is stored.
- **Guest sessions** are isolated per server-issued cookie.
- **No** email verification, password reset, SSO, MFA, or account recovery —
  add these (and HTTPS) before exposing the app to the public internet.
- **Memory** captures durable facts from ordinary conversation silently in the
  background, plus explicit "Remember this" commands; memories are owner-scoped
  and retrievable across conversations.
- Conversations and memories live in server-side SQLite, owned by account or
  guest session. Theme and provider preferences are browser-local.

See `SECURITY.md` for the full access model.

---

## Testing

```bash
npm test          # full suite (node --test)
node --test server/staticSecurity.test.mjs   # one file
```

The suite covers the AI adapter contracts, Tavily normalization and error
states, provider rate limits, auth and data owner-scoping, Orbit's router and
executor, Studio's job lifecycle, memory, and static-file security.

**Known environment issue:** on some Windows machines the runner intermittently
kills a test *file* mid-run with no assertion failure and empty stderr (a
native fault, not a test failure). The affected files pass when run directly —
if you see a file-level `✖ … test failed` with `0` assertion errors, re-run
that file on its own before assuming a regression.

---

## Security

- Never commit `.env`; it is gitignored along with `data/`, `*.db*`, `.backup/`
  and logs.
- The static file layer denies `.env`, databases, source, docs and backups.
- Developer endpoints fail closed: they require `WHYSPACE_DEV_SECRET` to be
  configured server-side and are not exposed in the UI.
- Orbit has no file access at all (see above).
- This project has **not** undergone a security audit and is **not**
  production-ready. Report issues privately to the maintainer.

---

## Documentation

- `SECURITY.md` — access model, data isolation, deployment limits
- `docs/` — design documents (PRD, TRD, system architecture, UI/UX, agent
  behaviour), in Markdown.
- `.env.example` — every supported environment variable

---

## Limitations and development status

- v1.0.0, single-maintainer, personal-project scale; no CI/CD, no deployment
  guides, no horizontal scaling story.
- **Not production-ready and not audited.** Login/signup attempts are
  window-rate-limited (`429`), but there is no account lockout, captcha, email
  verification, password reset, SSO, MFA, or account recovery, and no automated
  backup strategy.
- Cloud provider quota and rate limits apply and have been observed in live
  use; local Ollama performance depends entirely on your hardware.
- Creator Studio image/document jobs are tested but were not exercised against
  paid providers in this release audit; video generation is unimplemented.
- The `docs/*.md` design documents describe a longer-term "AI OS" vision
  (spatial desktop, program model) that is **not** what this codebase
  implements today.

---

## License

Licensed under the **Apache License, Version 2.0** — see [`LICENSE`](LICENSE).

Third-party components retain their own licences: Express, dotenv and KaTeX
(MIT), `openai` (Apache-2.0), Lucide icons (ISC).
