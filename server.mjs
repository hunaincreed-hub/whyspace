import 'dotenv/config';
import express from 'express';
import OpenAI from 'openai';
import { once } from 'node:events';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { AIProviderError, createOllamaProvider } from './server/aiProvider.mjs';
import { createRetryGate } from './server/retryGate.mjs';
import { logProviderDiagnostic } from './server/providerDiagnostics.mjs';
import {
  createLocalModelLister,
  resolveRequestedModel,
  resolveRequestedProvider
} from './server/aiProviders.mjs';
import { createAiRouter } from './server/aiRoutes.mjs';
import {
  readGeminiConfig,
  createGeminiModelLister,
  createGeminiHealthChecker,
  createGeminiProvider,
  toGeminiProviderError
} from './server/gemini.mjs';
import {
  readGroqConfig,
  createGroqModelLister,
  createGroqHealthChecker,
  createGroqClient,
  toGroqProviderError
} from './server/groq.mjs';
import { createTavilySearchProvider } from './server/tavily.mjs';
// Conversation Context Engine (Phase 4.1): duplicate-injection guard and
// context-window fitting for /api/generate. Provider-agnostic by design —
// budgets arrive from the provider registry below, never from this import.
import { estimateTokens, normalizeConversationMessages } from './server/context.mjs';
// Intelligent Context Builder (Phase 4.4): the ONE shared layer that decides
// what travels with a generate request (recent history verbatim, older
// history compressed when the whole conversation cannot fit) plus the
// model-aware budget resolver that sizes it for the selected model.
import { MAX_CONVERSATION_HISTORY, buildIntelligentContext } from './server/contextBuilder.mjs';
import { resolveContextBudget } from './server/contextBudget.mjs';
// Hybrid Memory System (Phase 4.2 + 4.3): turn-scoped candidate detection
// and owner-scoped SILENT capture — ONE shared intelligence layer for every
// provider. The provider never decides what gets saved; persistence is
// injected from server/data.mjs (additive chat_memories table).
import { buildMemoryContext, buildMemoryInstructions, createMemoryStore, detectMemoryCandidates, resolveCloudConsent, selectRelevantMemories, shouldIncludeMemories } from './server/memory.mjs';
import { createMemorySummaryService } from './server/memorySummary.mjs';
import { createMemoryRouter } from './server/memoryRoutes.mjs';
import { WHYSPACE_SYSTEM_PROMPT, buildRuntimeContext } from './server/personality.mjs';
import { buildEvidenceMessage, buildResearchInstructions, getSearchDecision, runResearch } from './server/research.mjs';
import { createWindowLimiter } from './server/rateLimit.mjs';
import { createAuthStore, createAuthService } from './server/auth.mjs';
import { createUserDataRouter, createUserDataStore } from './server/data.mjs';
import { createPublicRouter } from './server/static.mjs';
import { resolveHost, displayHost } from './server/network.mjs';
import { createTaskStore } from './orbit/store.mjs';
import { createOrbitRouter } from './orbit/router.mjs';
import { createOrbitModel, orbitGenerate, ORBIT_KEY_ENV, ORBIT_MODEL_ID, ORBIT_PROVIDER_LABEL } from './orbit/model.mjs';
// Creator Studio (Phase 1): provider-independent generation jobs — SQLite job
// store + in-process async service + provider registry (OpenAI images when a
// key is configured, built-in local PPTX/PDF, no video provider unless a
// credential exists). See studio/contract.mjs for the lifecycle.
import { createJobStore } from './studio/store.mjs';
import { createProviderRegistry } from './studio/providers.mjs';
import { createGenerationService } from './studio/service.mjs';
import { createStudioRouter } from './studio/router.mjs';

const app = express();
const requestedPort = Number(process.env.PORT) || 3000;
let port = requestedPort;
const MAX_PROMPT_LENGTH = 600;
const requestLimit = createWindowLimiter({ limit: 30, windowMs: 10 * 60 * 1000 });
const searchLimit = createWindowLimiter({ limit: 8, windowMs: 10 * 60 * 1000 });
const healthLimit = createWindowLimiter({ limit: 6, windowMs: 10 * 60 * 1000 });
// POST /api/ai/test (the composer's "Test model") performs a REAL upstream
// generation, so it gets its OWN window: a burst of tests can never spend
// the chat allowance, and repeated testing is bounded without ever blocking
// a single deliberate attempt.
const modelTestLimit = createWindowLimiter({ limit: 12, windowMs: 10 * 60 * 1000 });
// Generation jobs can cost real money per call (image providers), so Studio
// submissions get their own window — separate from chat and search limits so
// a burst of creations can never consume the chat allowance (or vice versa).
const studioLimit = createWindowLimiter({ limit: 30, windowMs: 60 * 60 * 1000 });
const researchStatuses = new Map();
const configuredProvider = process.env.AI_PROVIDER?.trim().toLowerCase();
const provider = configuredProvider || 'ollama';
const aiTimeout = Number(process.env.AI_TIMEOUT_MS) || 120_000;
const dataDir = process.env.WHYSPACE_DATA_DIR || 'data';
mkdirSync(dataDir, { recursive: true });
const authStore = createAuthStore({ dbPath: process.env.WHYSPACE_AUTH_DB || path.join(dataDir, 'auth.db') });
const auth = createAuthService({
  store: authStore,
  devEmails: String(process.env.WHYSPACE_DEV_EMAILS || process.env.WHYSPACE_DEV_EMAIL || '').split(','),
  devSecret: process.env.WHYSPACE_DEV_SECRET || ''
});
const userDataStore = createUserDataStore({ dbPath: process.env.WHYSPACE_USER_DATA_DB || path.join(dataDir, 'user-data.db') });
// Hybrid Memory System (Phase 4.2 + 4.3 remediation): SILENT capture of
// long-term facts. Candidates detected in a turn are written straight through
// the adapter below into the SAME user database (additive chat_memories table
// in user-data.db — no second database, no existing table touched), so they
// survive a restart. Every adapter call passes the server-resolved owner
// (never a client-supplied id), which keeps reads and writes isolated per
// user inside the schema's (owner_key, id) primary key. There is no staging,
// no approval step and nothing for the UI to render (§1).
// Deletion hooks also drop the DERIVED Memory Summary (§3/§4), so removed
// content can never resurface from stale derived data.
const summaryHooks = { onFactsRemoved: () => {} };
const memoryPersistence = {
  list: (ownerKey) => userDataStore.listChatMemories(ownerKey),
  insert: (ownerKey, memory) => userDataStore.insertChatMemory(ownerKey, memory),
  update: (ownerKey, id, patch) => userDataStore.updateChatMemory(ownerKey, id, patch),
  delete: (ownerKey, id) => {
    userDataStore.deleteChatMemory(ownerKey, id);
    summaryHooks.onFactsRemoved(ownerKey);
    return { ok: true }; // idempotent: already gone is still the desired state
  },
  // Clear ALL facts for an owner (Settings → "Clear all"). Conversations are
  // a separate table and are never touched.
  deleteAll: (ownerKey) => {
    const cleared = userDataStore.deleteAllChatMemories(ownerKey);
    summaryHooks.onFactsRemoved(ownerKey);
    return { ok: true, cleared };
  },
  // Conflict replacement is ONE transaction in data.mjs (delete old + insert
  // new, commit or roll back together) — never a half-applied update. The
  // replacement still describes the same fact, so the summary stays valid
  // until its fingerprint check marks it stale.
  replace: (ownerKey, oldId, memory) => userDataStore.replaceChatMemory(ownerKey, oldId, memory),
  // Cloud-sharing consent (remediation §7): the SAME adapter carries the
  // per-owner setting reads/writes (owner_settings table, same database), so
  // consent is persisted server-side and survives a restart.
  getSetting: (ownerKey, key) => userDataStore.getSetting(ownerKey, key),
  setSetting: (ownerKey, key, input) => userDataStore.setSetting(ownerKey, key, input)
};
const memoryStore = createMemoryStore({ persistence: memoryPersistence });

const providerConfig = {
  ollama: {
    key: null,
    defaultModel: 'qwen2.5:3b',
    label: 'Ollama'
  },
  groq: {
    key: process.env.GROQ_API_KEY,
    baseURL: 'https://api.groq.com/openai/v1',
    defaultModel: 'openai/gpt-oss-20b',
    label: 'Groq'
  },
  gemini: {
    key: process.env.GEMINI_API_KEY,
    // Gemini uses its own native REST protocol (server/gemini.mjs), never the
    // OpenAI SDK — this entry only names the boot default for logging and the
    // allowlist check above.
    baseURL: undefined,
    defaultModel: 'gemini-3.5-flash-lite',
    label: 'Google Gemini'
  },
  openrouter: {
    key: process.env.OPENROUTER_API_KEY || process.env.OPENAI_API_KEY,
    baseURL: 'https://openrouter.ai/api/v1',
    defaultModel: 'openai/gpt-4o-mini',
    label: 'OpenRouter'
  },
  openai: {
    key: process.env.OPENAI_API_KEY,
    baseURL: undefined,
    defaultModel: 'gpt-4o-mini',
    label: 'OpenAI'
  }
};

const activeProvider = providerConfig[provider];
if (!activeProvider) {
  throw new Error(`Unsupported AI_PROVIDER "${provider}". Use ollama, groq, openai, or openrouter.`);
}

const model = provider === 'ollama'
  ? process.env.OLLAMA_MODEL || process.env.AI_MODEL || activeProvider.defaultModel
  : provider === 'gemini'
    ? process.env.GEMINI_MODEL || activeProvider.defaultModel
    : provider === 'groq'
      ? process.env.GROQ_MODEL || activeProvider.defaultModel
      : process.env.AI_MODEL || activeProvider.defaultModel;

// Local AI is ALWAYS available as a selectable provider: it needs no cloud
// key and no internet, so it is constructed regardless of which provider
// serves the boot default (see the request-scoped registry below). Existing
// local configuration, streaming, context, and health checks are untouched.
const localModel = process.env.OLLAMA_MODEL || (provider === 'ollama' ? process.env.AI_MODEL : null) || providerConfig.ollama.defaultModel;
const localBaseUrl = process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434';
// Hoisted so the context engine's budget (registry below) is EXACTLY the
// num_ctx/num_predict sent upstream — one source of truth, no drift.
// Phase 5: the default window is 8192, not 4096. Ollama SILENTLY TRUNCATES
// the head of any prompt longer than num_ctx (verified live: a probe with a
// secret in the system prompt lost it once the prompt exceeded the window),
// and a research request at 4096 (system ~780 tok + evidence ~4000 tok +
// output reserve + safety) overflowed the window — dropping WHYspace's OWN
// system prompt from every research answer and flooring history at 128
// tokens. 8192 keeps system + evidence + history + output inside one window.
const localNumCtx = Number(process.env.OLLAMA_NUM_CTX) || 8192;
const localNumPredict = Number(process.env.OLLAMA_NUM_PREDICT) || 512;
const ollamaProvider = createOllamaProvider({
  baseUrl: localBaseUrl,
  model: localModel,
  timeout: Number(process.env.OLLAMA_TIMEOUT_MS) || 120_000,
  // Time-to-first-byte allowance: Ollama emits nothing while it queues and
  // prefills a large research prompt on CPU (minutes, measured live — and it
  // does not flush response headers until the first token), so the startup
  // window is separate from the per-chunk inactivity timeout. 600 s covers
  // the worst-case full 8192-token window at the slowest measured prefill
  // rate (~14 tok/s ≈ 585 s); the 900 s stream ceiling still bounds the run.
  startupTimeout: Number(process.env.OLLAMA_STARTUP_TIMEOUT_MS) || 600_000,
  numCtx: localNumCtx,
  numPredict: localNumPredict,
  keepAlive: process.env.OLLAMA_KEEP_ALIVE || '10m'
});
// Tavily is the ONLY web-search provider (server/tavily.mjs). The research
// pipeline stays provider-independent; there is no fallback provider and no
// silent switch to anything else.
const searchProvider = createTavilySearchProvider();
// Only OpenAI-compatible boot providers get an SDK client built here. A
// Gemini boot must NEVER construct one (Gemini speaks its own protocol —
// server/gemini.mjs — and its key must never be handed to the OpenAI SDK),
// and an unconfigured key means no client at all.
const client = ['groq', 'openrouter', 'openai'].includes(provider) && activeProvider.key
  ? new OpenAI({
      apiKey: activeProvider.key,
      timeout: aiTimeout,
      ...(activeProvider.baseURL ? { baseURL: activeProvider.baseURL } : {}),
      ...(provider === 'openrouter' ? {
        defaultHeaders: {
          'HTTP-Referer': `http://localhost:${port}`,
          'X-OpenRouter-Title': 'WHYspace'
        }
      } : {})
    })
  : null;

// --- AI Provider Manager ---------------------------------------------------
// Chat UI -> provider selection -> { Local AI | Google Gemini | Groq }, every
// hop through this local Node server. A chat request may name the provider it
// wants (`provider` in the /api/generate body); the choice is resolved PER
// REQUEST and never mutates global state, so one user's selection cannot
// change another user's routing. There is no fallback in either direction: a
// failing provider reports its own error and the selection stays as it is.
// Keys are read once from dotenv, used only server-side, with `configured`
// as the only value that ever leaves this process. Gemini generates through
// its own module (native Gemini REST protocol); Groq generates through the
// OpenAI-compatible SDK client with the key passed EXPLICITLY so the SDK can
// never fall back to OPENAI_API_KEY.
const geminiConfig = readGeminiConfig(process.env);
const groqConfig = readGroqConfig(process.env);
const geminiProvider = geminiConfig.configured
  ? createGeminiProvider(geminiConfig, { timeout: aiTimeout })
  : null;
const groqClient = createGroqClient(groqConfig, { timeout: aiTimeout });
// --- Model discovery -------------------------------------------------------
// ONE lister instance per provider, shared by the settings health probe and
// the model picker: opening Settings therefore costs at most ONE upstream
// listing per cache window, refresh is the only way to bypass that cache, and
// a classified failure (401/403/429) keeps being served from cache instead of
// being re-asked on every render. All listers are I/O-free at construction.
const localModelLister = createLocalModelLister({ baseUrl: localBaseUrl });
const geminiModelLister = createGeminiModelLister();
const geminiHealth = createGeminiHealthChecker({ lister: geminiModelLister });
const groqModelLister = createGroqModelLister();
const groqHealth = createGroqHealthChecker({ lister: groqModelLister });

const providerRegistry = new Map([
  ['ollama', {
    id: 'ollama',
    label: 'Ollama',
    kind: 'local',
    location: 'local',
    model: localModel,
    client: null,
    generator: ollamaProvider,   // native generate/generateStream interface
    localProvider: ollamaProvider,
    configured: true,
    // Conversation Context Engine (Phase 4.1): the local window we SET via
    // num_ctx/num_predict is the model's real limit — budget exactly to it.
    contextWindowTokens: localNumCtx,
    outputReserveTokens: localNumPredict,
    // Capabilities consumed by /api/ai/health and /api/ai/models (server/aiRoutes.mjs).
    checkHealth: ({ model }) => ollamaProvider.healthCheck({ model }),
    listModels: ({ refresh }) => localModelLister({ refresh })
  }],
  ['gemini', {
    id: 'gemini',
    label: 'Google Gemini',
    kind: 'gemini',
    location: 'cloud',
    model: geminiConfig.model,
    client: null,
    generator: geminiProvider,   // null until GEMINI_API_KEY is configured
    localProvider: null,
    configured: geminiConfig.configured,
    keyEnv: 'GEMINI_API_KEY',
    // Context Engine budget: Gemini's listing exposes no context window, so
    // use a floor every selectable Gemini model comfortably exceeds — never
    // a guess that could overflow a small model.
    contextWindowTokens: 32768,
    outputReserveTokens: 2048,
    checkHealth: ({ model }) => geminiHealth(geminiConfig, { model }),
    listModels: ({ refresh }) => geminiModelLister(geminiConfig, { refresh })
  }],
  ['groq', {
    id: 'groq',
    label: 'Groq',
    kind: 'openai',
    apiStyle: 'chat-completions',
    location: 'cloud',
    model: groqConfig.model,
    client: groqClient,          // OpenAI-compatible chat completions + streaming
    generator: null,
    localProvider: null,
    configured: groqConfig.configured,
    keyEnv: 'GROQ_API_KEY',
    // Context Engine budget: the active Groq models span 4096…131072 tokens
    // and /api/generate has no per-model window at hand, so budget to the
    // SMALLEST active window — long histories trim early, but no selection
    // can ever overflow its context limit.
    contextWindowTokens: 4096,
    outputReserveTokens: 1024,
    checkHealth: ({ model }) => groqHealth(groqConfig, { model }),
    listModels: ({ refresh }) => groqModelLister(groqConfig, { refresh })
  }]
]);
// The boot default may still name a legacy remote provider (AI_PROVIDER=groq…);
// keep those deployments working when a request carries no provider field.
// They expose no model discovery: the settings UI says so explicitly instead
// of pretending the list came back empty.
if (!providerRegistry.has(provider)) {
  providerRegistry.set(provider, {
    id: provider,
    label: activeProvider.label,
    kind: 'openai',
    apiStyle: provider === 'openai' ? 'responses' : 'chat-completions',
    location: null,
    model,
    client,
    generator: null,
    localProvider: null,
    configured: Boolean(client)
  });
}

// Resolve a request's provider against the registry (allowlisted above).
const resolveProviderSelection = (requested) =>
  providerRegistry.get(resolveRequestedProvider(requested, provider, [...providerRegistry.keys()]));


// Conversation context can include several assistant replies; keep a bounded request size
// without rejecting normal multi-turn chats before the route can return a useful error.
app.use(express.json({ limit: '100kb' }));
app.use(auth.middleware);
app.use('/api/auth', auth.routes());
app.use('/api/data', createUserDataRouter({ store: userDataStore, ensureOwner: auth.ensureGuest }));
// --- Memory Summary (Phase 4.3 remediation §3) -------------------------------
// The summary is a DERIVED view of the stored facts. Generation prefers the
// LOCAL model (facts never leave the machine); only if no local generator
// exists does it consider the boot provider, and a CLOUD provider is gated
// server-side by the owner's persisted consent — the browser can never
// authorize a transmission by pressing Refresh.
const summarySystemPrompt = 'You output ONLY the requested JSON object. Never invent facts.';
const summaryProviderSelection = () => {
  const local = providerRegistry.get('ollama');
  if (local?.generator) return local;
  return resolveProviderSelection(undefined);
};
// Server-side consent gate used by the refresh route AND re-checked inside
// generateSummary itself (defense in depth for §7).
const resolveGenerationAllowed = (ownerKey) => {
  const selection = summaryProviderSelection();
  if (!selection?.generator && !selection?.client) return false;
  if (selection.location === 'local') return true;
  return resolveCloudConsent(memoryStore.getConsent(ownerKey));
};
const generateSummary = async (prompt, { ownerKey } = {}) => {
  const messages = [
    { role: 'system', content: summarySystemPrompt },
    { role: 'user', content: prompt }
  ];
  const runOn = async (selection) => {
    if (selection.generator) {
      const result = await selection.generator.generate(messages, { model: selection.model });
      if (!result?.text?.trim()) throw new Error('The model returned an empty response.');
      return result.text;
    }
    if (selection.client && selection.apiStyle === 'chat-completions') {
      const result = await selection.client.chat.completions.create({ model: selection.model, messages });
      const text = result.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('The model returned an empty response.');
      return text;
    }
    throw new Error('This provider cannot generate summaries.');
  };
  // LOCAL first (facts stay on the machine). Only when the local generator
  // fails does the boot provider get a turn, and only when the owner's
  // persisted consent allows a cloud transmission — re-checked here even
  // though the route already gated it (defense in depth, §7).
  const candidates = [providerRegistry.get('ollama'), resolveProviderSelection(undefined)]
    .filter(Boolean)
    .filter((selection, index, all) => all.findIndex((other) => other.id === selection.id) === index);
  const allowed = candidates.filter((selection) =>
    selection.location === 'local' || resolveCloudConsent(memoryStore.getConsent(ownerKey)));
  if (!allowed.length) throw new Error('No model is available to generate a summary.');
  let lastError = null;
  for (const selection of allowed) {
    try {
      return await runOn(selection);
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error('The summary could not be generated.');
};
const memorySummaryService = createMemorySummaryService({
  listFacts: (ownerKey) => memoryStore.listApproved(ownerKey),
  loadSummary: (ownerKey) => userDataStore.getMemorySummary(ownerKey),
  saveSummary: (ownerKey, summary) => userDataStore.saveMemorySummary(ownerKey, summary),
  deleteSummary: (ownerKey) => { userDataStore.deleteMemorySummary(ownerKey); },
  generate: generateSummary
});
summaryHooks.onFactsRemoved = (ownerKey) => memorySummaryService.handleFactsRemoved(ownerKey);

// Memory management API (Phase 4.3): same owner resolution as /api/data, so
// a visitor without a session gets a guest identity and can never read or
// act on another visitor's memories.
app.use('/api/memory', createMemoryRouter({
  store: memoryStore,
  ensureOwner: auth.ensureGuest,
  summary: memorySummaryService,
  resolveGenerationAllowed
}));
// Public assets only (index.html, /assets/**, /node_modules/katex/dist/**).
// The former `express.static('.')` served the working directory — including
// data/*.db, source and .env — to anyone who could reach the port.
const projectRoot = path.dirname(fileURLToPath(import.meta.url));
app.use(createPublicRouter({ rootDir: projectRoot }));

// Health check + model discovery for whichever provider the caller asks about,
// plus POST /api/ai/test — the composer's explicit "Test model" (all three
// routes live in server/aiRoutes.mjs, driven by the registry above).
// Cloud probes are cached (~30s) and report reachability + key configuration
// only — the key itself never leaves the server, in any form. `?model=` carries
// the user's per-provider selection so the status line describes the model that
// would actually run, not just the boot default.
//
// The test route gets the SAME treatment as /api/generate: its own rate
// window, the shared per-provider retry gate, and the shared error
// classification — so a test failure reads exactly like a chat failure
// (same codes, same fixed copy) and can never leak an upstream message.
// The gate/diagnostics references below resolve at CALL time (a request can
// only arrive long after module init), which is why they may be declared
// further down, next to the gate itself.
const classifyModelTestError = (error, { provider, model, label }) => {
  const mapped = error instanceof AIProviderError
    ? error
    : (provider === 'groq' ? toGroqProviderError(error)
      : provider === 'gemini' ? toGeminiProviderError(error)
      : null);
  const meta = mapped?.meta || {};
  const retryAfter = retryAfterFromMeta(meta);
  logProviderDiagnostic({
    provider,
    model,
    transport: 'test',
    httpStatus: meta.httpStatus ?? mapped?.status ?? error?.status ?? null,
    code: mapped?.code || error?.code || null,
    upstreamType: meta.upstreamType,
    upstreamCode: meta.upstreamCode,
    upstreamReason: meta.upstreamReason,
    retryAfterSec: retryAfter,
    requestId: meta.requestId
  });
  // Arm the gate ONLY from an explicit provider-requested delay, exactly as
  // the chat path does — a refused test also refuses the next chat attempt
  // during the window the PROVIDER asked for.
  if (mapped && retryAfter !== null) providerRetryGate.set(provider, retryAfter, mapped.code);
  if (mapped) {
    return { status: mapped.status, code: mapped.code, message: mapped.message, ...(retryAfter !== null ? { retryAfter } : {}) };
  }
  if (provider === 'ollama') {
    return { status: 502, code: 'OLLAMA_GENERATION_ERROR', message: 'Local AI could not run the test. Check the configured Ollama model and try again.' };
  }
  return { status: 502, code: 'AI_PROVIDER_UNAVAILABLE', message: `${label || 'The selected provider'} could not run the test. Try again in a moment.` };
};

app.use('/api/ai', createAiRouter({
  resolveProvider: resolveProviderSelection,
  limit: (key) => modelTestLimit(key),
  gate: (providerId) => providerRetryGate.check(providerId),
  classifyError: classifyModelTestError
}));

app.get('/api/web-search/health', async (request, response) => {
  const allowance = healthLimit(request.ip || request.socket.remoteAddress || 'unknown');
  if (!allowance.allowed) {
    response.set('Retry-After', String(allowance.retryAfterSeconds));
    return response.status(429).json({ provider: searchProvider.name, status: 'OFFLINE', error: 'Health check limit reached. Please retry later.' });
  }
  const health = await searchProvider.healthCheck();
  // Honest Tavily health (server/tavily.mjs): OFFLINE without a valid key
  // (with the exact setup instruction), ONLINE only after a real probe of
  // Tavily's free usage endpoint — never because a key merely exists.
  return response.status(health.status === 'OFFLINE' ? 503 : 200).json({
    provider: 'Tavily',
    status: health.status,
    mode: health.mode,
    keyConfigured: health.keyConfigured,
    keyEnv: health.keyEnv,
    ...(health.lastSuccessAt ? { lastSuccessAt: health.lastSuccessAt } : {}),
    ...(health.lastSearchFailure ? { lastSearchFailure: health.lastSearchFailure } : {}),
    ...(health.code ? { code: health.code } : {}),
    ...(health.error ? { error: health.error } : {})
  });
});

app.get('/api/research-status/:requestId', (request, response) => {
  const ownerKey = auth.ensureGuest(request, response);
  const requestId = String(request.params.requestId || '');
  if (!/^[a-f0-9-]{36}$/i.test(requestId)) return response.status(400).json({ error: 'Invalid request identifier.' });
  const state = researchStatuses.get(requestId);
  if (!state || state.ownerKey !== ownerKey || state.expiresAt < Date.now()) {
    researchStatuses.delete(requestId);
    return response.json({ status: 'IDLE' });
  }
  return response.json({ status: state.status });
});

// --- Provider retry cooldown ------------------------------------------------
// One in-memory gate per provider, armed ONLY when the provider itself
// named a delay (Retry-After header or a "try again in Ns" phrase in its
// message) — never on a guessed default. A refused request answers early
// with the SAME classified code and the remaining seconds; nothing is ever
// auto-retried, and a provider that asked for no delay is never locked.
const providerRetryGate = createRetryGate();

// meta.retryAfterSec → whole seconds, or null when the provider supplied
// no usable delay (never a synthetic one).
const retryAfterFromMeta = (meta) => {
  const value = Number(meta?.retryAfterSec);
  return Number.isFinite(value) && value >= 1 ? Math.ceil(value) : null;
};

app.post('/api/generate', async (request, response) => {
  const ownerKey = auth.ensureGuest(request, response);
  const requestStartedAt = performance.now();
  const requestAbortController = new AbortController();
  const abortOnDisconnect = () => requestAbortController.abort();
  request.once('aborted', abortOnDisconnect);
  response.once('close', () => {
    if (!response.writableEnded) abortOnDisconnect();
  });
  // Conversation Context Engine (Phase 4.1), stage 1: structural cleanup and
  // the duplicate-injection guard — one provider-agnostic step. Phase 4.4
  // raises the recency cap to MAX_CONVERSATION_HISTORY (200 = the persisted
  // conversation limit in server/data.mjs), so a long conversation is no
  // longer silently trimmed to 24 messages before the builder can see it;
  // what is actually SENT is decided by the token budget, not a fixed count.
  // The Intelligent Context Builder runs later, once the system prompt and
  // research evidence sizes are known (see stage 2 near modelMessages).
  const requestedMessages = normalizeConversationMessages(request.body?.messages, { maxMessages: MAX_CONVERSATION_HISTORY });
  const prompt = String(request.body?.prompt || '').trim();
  const messages = requestedMessages.length ? requestedMessages : (prompt ? [{ role: 'user', content: prompt }] : []);
  const shouldStream = request.body?.stream === true;

  // Request-scoped provider selection: the UI's "Local AI / Gemini / Groq" choice
  // arrives as `provider`, is allowlisted server-side, and shadows the module
  // defaults below — so every label, model, client, and branch in this route
  // resolves to the provider the USER selected. No silent fallback: if that
  // provider is unavailable, this request fails with that provider's error.
  const selection = resolveProviderSelection(request.body?.provider);
  const provider = selection.id;
  const activeProvider = selection;
  const client = selection.client;
  // `generator` is the native generate/generateStream interface (Ollama,
  // Gemini); `client` is the OpenAI-compatible SDK client (Groq, Ollama
  // Cloud, OpenRouter, OpenAI). Exactly one of them serves a request.
  const generator = selection.generator;

  // Honest availability: a provider with neither a generator nor a client
  // (cloud provider whose key is missing) fails HERE with its own error and
  // the env var that would fix it. It is never swapped for another provider.
  if (!generator && !client) {
    const hint = selection.keyEnv
      ? `No ${selection.keyEnv} is configured. Add it to .env, then restart WHYspace.`
      : `${selection.label} is not available on this server.`;
    return response.status(503).json({ code: 'AI_PROVIDER_NOT_CONFIGURED', error: hint });
  }

  // WHICH MODEL: the browser sends the model the USER selected for this
  // provider. It is validated here against one strict pattern (never a list of
  // guesses) and used verbatim for the whole request. An empty value means
  // "this provider's configured default" (a client that has not chosen yet);
  // an invalid value is rejected with 400/AI_MODEL_INVALID — it is never
  // replaced by another model, and a failure later on never rewrites it.
  const requestedModel = String(request.body?.model ?? '').trim();
  const modelSelection = resolveRequestedModel(requestedModel, selection.model);
  if (!modelSelection.ok) {
    return response.status(400).json({ code: modelSelection.code, error: modelSelection.error });
  }
  const model = modelSelection.model;

  // Retry timing: if THIS provider explicitly asked for a delay on its last
  // failure, refuse early with the SAME classified code and the REMAINING
  // seconds — instead of firing straight into a window the provider just
  // closed. The gate never retries anything; the user still decides when to
  // send. Providers with no requested delay (or none on record) pass.
  const gateState = providerRetryGate.check(provider);
  if (gateState.blocked) {
    logProviderDiagnostic({ provider, model, transport: 'gate', httpStatus: 429, code: gateState.code, retryAfterSec: gateState.retryAfter });
    response.set('Retry-After', String(gateState.retryAfter));
    return response.status(429).json({
      code: gateState.code || 'AI_PROVIDER_RATE_LIMITED',
      error: `${activeProvider.label} asked for a short wait before the next request. Try again in ${gateState.retryAfter}s.`,
      retryAfter: gateState.retryAfter
    });
  }

  const currentPrompt = [...messages].reverse().find((message) => message.role === 'user')?.content || '';
  const explicitSearch = request.body?.searchWeb === true;
  const researchRequestId = String(request.body?.researchRequestId || '');
  const validResearchRequestId = /^[a-f0-9-]{36}$/i.test(researchRequestId);
  if (!currentPrompt || currentPrompt.length > MAX_PROMPT_LENGTH) {
    return response.status(400).json({ error: 'Please enter a prompt of up to 600 characters.' });
  }

  // Hybrid Memory System (Phase 4.2 + 4.3): conservative, turn-scoped
  // detection on the SHARED intelligence layer — every provider produces
  // identical candidates because detection never sees which model answered.
  // Nothing is saved here: candidates are captured silently at the first
  // success point below (captureMemoryFacts), with no card and no prompt.
  const memoryDetection = detectMemoryCandidates(currentPrompt);

  // Hybrid Memory System (Phase 4.3): shared memory retrieval runs in THIS
  // route, BEFORE any provider dispatch, so every selectable provider (local
  // or cloud) receives the identical context built from the same
  // owner-scoped store — one memory source, one retrieval path, no
  // provider-specific store. Relevance selection and size limits are basic
  // by design (advanced context budgeting belongs to Phase 4.4).
  const approvedMemories = memoryStore.listApproved(ownerKey);
  // Privacy gate (§8 + remediation §4): consent is resolved SERVER-SIDE
  // from the owner's PERSISTED preference (owner_settings row, default ON
  // when the user never chose). The browser's `shareMemoriesWithCloud` body
  // flag is display-only and deliberately IGNORED — a tampered client can
  // never authorize a cloud transmission, and an explicit OFF is honoured
  // across conversations and restarts. Local providers always receive the
  // memory context (nothing leaves the machine); a cloud/unknown provider
  // receives it only when consent allows. Detection never reaches a provider
  // either (it only ever sees what the user typed).
  const cloudConsent = resolveCloudConsent(memoryStore.getConsent(ownerKey));
  const includeMemories = shouldIncludeMemories({
    location: selection.location,
    shareMemoriesWithCloud: cloudConsent
  });
  const retrievedMemories = includeMemories ? selectRelevantMemories(approvedMemories, currentPrompt) : [];
  // totalKnown tells the context block that memories EXIST but none matched:
  // the model must admit nothing is saved instead of guessing a value.
  const memoryContext = buildMemoryContext(retrievedMemories, { totalKnown: includeMemories ? approvedMemories.length : 0 });

  const clientKey = request.ip || request.socket.remoteAddress || 'unknown';
  const requestAllowance = requestLimit(clientKey);
  if (!requestAllowance.allowed) {
    response.set('Retry-After', String(requestAllowance.retryAfterSeconds));
    return response.status(429).json({ error: 'WHYspace request limit reached. Please wait before sending another message.' });
  }
  const searchDecision = getSearchDecision(currentPrompt, explicitSearch);
  const searchRequired = searchDecision.required;
  if (searchRequired) {
    const searchAllowance = searchLimit(clientKey);
    if (!searchAllowance.allowed) {
      response.set('Retry-After', String(searchAllowance.retryAfterSeconds));
      return response.status(429).json({ error: 'Web research limit reached. Please wait before searching again.' });
    }
  }

  // Estimated input size for THIS dispatch (system prompt + history +
  // evidence), computed once the context is built and reported on any
  // failure — a size NUMBER only, never the content itself (§8).
  let inputTokenEstimate = null;

  // ONE diagnostic + gate helper for BOTH transports, so a failure on the
  // streaming path (the UI's default — which previously left NO server-side
  // trace) is recorded with the same sanitized fields as a JSON failure:
  // provider, model, transport, upstream status, classified code, upstream
  // type/code/reason, retry timing, Groq rate-limit counters, request id,
  // timestamp, input-token estimate. The logger whitelists these scalars
  // only — never keys, headers, bodies, memories, or conversation text.
  // A gate entry is armed ONLY on an explicit provider-requested delay.
  const recordProviderFailure = ({ transport, mapped = null, error = null }) => {
    const meta = mapped?.meta || {};
    const retryAfter = retryAfterFromMeta(meta);
    logProviderDiagnostic({
      provider,
      model,
      transport,
      httpStatus: meta.httpStatus ?? mapped?.status ?? error?.status ?? null,
      code: mapped?.code || error?.code || null,
      upstreamType: meta.upstreamType,
      upstreamCode: meta.upstreamCode,
      upstreamReason: meta.upstreamReason,
      retryAfterSec: retryAfter,
      remainingRequests: meta.remainingRequests,
      remainingTokens: meta.remainingTokens,
      resetRequests: meta.resetRequests,
      resetTokens: meta.resetTokens,
      requestId: meta.requestId,
      inputTokenEstimate
    });
    if (mapped && retryAfter !== null) {
      providerRetryGate.set(provider, retryAfter, mapped.code);
    }
  };

  try {
    if (validResearchRequestId) {
      researchStatuses.set(researchRequestId, { ownerKey, status: searchRequired ? 'SEARCHING_WEB' : 'NOT_REQUIRED', expiresAt: Date.now() + 60_000 });
    }
    const research = await runResearch({ prompt: currentPrompt, explicit: explicitSearch, provider: searchProvider, signal: requestAbortController.signal });
    if (requestAbortController.signal.aborted) {
      researchStatuses.delete(researchRequestId);
      return;
    }
    const searchOutcome = research.available
      ? 'SEARCH_SUCCESS'
      : !research.attempted
        ? 'SEARCH_NO_RESULTS'
        : research.status === 'SEARCH_NO_RESULTS'
          ? 'SEARCH_NO_RESULTS'
          : research.status === 'SEARCH_BLOCKED'
            ? 'SEARCH_BLOCKED'
            : 'SEARCH_ERROR';
    console.info('[WHYspace diagnostic]', JSON.stringify({
      searchDecision: explicitSearch ? 'SEARCH_EXPLICIT' : searchRequired ? 'SEARCH_REQUIRED' : 'SEARCH_NOT_REQUIRED',
      searchMode: searchDecision.mode,
      searchProvider: searchProvider.name,
      searchStatus: searchRequired ? searchOutcome : 'NOT_RUN',
      searchResults: research.sources?.length || 0,
      // Which engine actually answered — a fallback switch is never silent.
      searchSupplier: research.supplier || null,
      aiProvider: activeProvider.label,
      model,
      currentDate: new Date().toISOString().slice(0, 10)
    }));
    if (searchRequired && !research.available) {
      researchStatuses.delete(researchRequestId);
      const categoryStatus = research.status === 'SEARCH_BLOCKED' ? 429
        : research.status === 'SEARCH_TIMEOUT' ? 504
          : research.status === 'SEARCH_NO_RESULTS' ? 404
            : research.status === 'SEARCH_AUTH_ERROR' ? 401
              : 502;
      return response.status(categoryStatus).json({ code: research.status, error: research.error || 'The search provider returned no results. No live sources are available to verify this answer.' });
    }
    if (researchRequestId && /^[a-f0-9-]{36}$/i.test(researchRequestId) && searchRequired) {
      researchStatuses.set(researchRequestId, { ownerKey, status: 'REVIEWING_SOURCES', expiresAt: Date.now() + 60_000 });
    }
    const researchInstructions = research.available ? buildResearchInstructions(research) : '';
    const currentDateTime = new Intl.DateTimeFormat('en-US', { dateStyle: 'full', timeStyle: 'long' }).format(new Date());
    const runtimeContext = buildRuntimeContext({
      provider: activeProvider.label,
      model,
      searchProvider: searchProvider.name,
      currentDateTime,
      knowledgeMode: research.available ? 'WEB_RESEARCH' : 'KNOWLEDGE_ONLY'
    });
    const systemPrompt = [WHYSPACE_SYSTEM_PROMPT, runtimeContext, researchInstructions, memoryContext, buildMemoryInstructions(memoryDetection)].filter(Boolean).join('\n\n');
    // Conversation Context Engine (Phase 4.1) stage 2 + Intelligent Context
    // Builder (Phase 4.4): the evidence message (appended AFTER the history)
    // is reserved here too, so prompt + history + evidence + reply all stay
    // inside the window.
    const evidenceMessage = research.available ? buildEvidenceMessage(research) : null;
    // Model-aware budget for THIS request (§4): verified local configuration
    // → per-model metadata → provider registry floor → conservative default
    // when the model's limit is unknown. Numbers only — no provider id is
    // named here, so the resolution adapts to the selected provider/model
    // without any provider-specific context logic.
    const contextBudget = resolveContextBudget({
      location: selection.location,
      contextWindowTokens: selection.contextWindowTokens,
      outputReserveTokens: selection.outputReserveTokens,
      model
    });
    // The shared builder (§3/§5/§9): the WHOLE conversation verbatim when it
    // fits; otherwise the recent window stays verbatim and the older
    // conversation is compressed into one clearly-labeled system block while
    // the originals are excluded from the dispatched history (no duplication,
    // persistent history untouched). Every dispatch branch below consumes
    // built.systemPrompt and built.messages — one context for every provider
    // and both transport modes (§7); adapters only format it.
    const built = buildIntelligentContext({
      prompt: currentPrompt,
      messages,
      systemPrompt,
      evidenceContent: evidenceMessage?.content || '',
      budget: contextBudget
    });
    // Size-only diagnostic (§8/§9): sizes and decisions, NEVER content —
    // private context is not written to the log.
    console.info('[WHYspace context]', JSON.stringify({
      provider: selection.id,
      model,
      budgetSource: built.stats.budgetSource,
      windowTokens: built.stats.windowTokens,
      historyBudgetTokens: built.stats.historyBudgetTokens,
      messagesIn: built.stats.messagesIn,
      messagesOut: built.stats.messagesOut,
      olderTotal: built.stats.olderTotal,
      compressed: built.stats.compressed,
      cacheHit: built.stats.cacheHit,
      compressionChars: built.stats.compressionChars,
      systemPromptChars: built.systemPrompt.length
    }));
    const modelMessages = evidenceMessage ? [...built.messages, evidenceMessage] : built.messages;
    // Failure-side diagnostic only (§8): how many input tokens this dispatch
    // would carry — sizes, never content.
    inputTokenEstimate = estimateTokens(built.systemPrompt)
      + modelMessages.reduce((total, entry) => total + estimateTokens(entry?.content), 0);
    if (researchRequestId && /^[a-f0-9-]{36}$/i.test(researchRequestId) && searchRequired) {
      researchStatuses.set(researchRequestId, { ownerKey, status: 'WRITING_ANSWER', expiresAt: Date.now() + 60_000 });
    }

    const finalPayload = {
      provider: activeProvider.label,
      model,
      research: { status: research.status, attempted: research.attempted, available: research.available, retrievedAt: research.retrievedAt, supplier: research.supplier ?? null },
      sources: research.sources || []
    };

    // Hybrid Memory System (Phase 4.3 §2): capture this turn's candidates
    // exactly once, at the FIRST success point — failed or aborted requests
    // never store anything. Capture is SILENT: dedupe, secret scan and
    // conflict resolution (the newest statement replaces the outdated fact)
    // all happen inside the store, and nothing is returned to the UI, so no
    // card, chip or extraction message ever appears in the conversation.
    let capturedMemoryFacts = null;
    const captureMemoryFacts = () => {
      if (requestAbortController.signal.aborted || response.destroyed) return;
      capturedMemoryFacts ??= memoryStore.capture(ownerKey, memoryDetection.candidates);
      return capturedMemoryFacts;
    };

    if (shouldStream) {
      response.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      response.setHeader('Cache-Control', 'no-cache, no-transform');
      response.setHeader('Connection', 'keep-alive');
      response.setHeader('X-Accel-Buffering', 'no');
      response.socket?.setNoDelay(true);
      response.flushHeaders?.();
      const emit = (payload) => response.write(`data: ${JSON.stringify(payload)}\n\n`);
      const includeStreamMetrics = request.body?.streamMetrics === true;
      const forwarding = { firstChunkAt: null, count: 0, totalForwardMs: 0, maxForwardMs: 0, totalWriteMs: 0, maxWriteMs: 0, backpressureMs: 0 };
      let backendPreModelMs = null;
      const handleChunk = async (text, upstreamReceivedAt = performance.now()) => {
        const startedAt = performance.now();
        forwarding.firstChunkAt ??= startedAt;
        const writable = emit({ type: 'chunk', text, model, research: finalPayload.research, sources: finalPayload.sources, provider: activeProvider.label });
        const forwardMs = startedAt - upstreamReceivedAt;
        forwarding.totalForwardMs += forwardMs;
        forwarding.maxForwardMs = Math.max(forwarding.maxForwardMs, forwardMs);
        const writeMs = performance.now() - startedAt;
        forwarding.count += 1;
        forwarding.totalWriteMs += writeMs;
        forwarding.maxWriteMs = Math.max(forwarding.maxWriteMs, writeMs);
        if (!writable) {
          const drainStartedAt = performance.now();
          await once(response, 'drain');
          forwarding.backpressureMs += performance.now() - drainStartedAt;
        }
      };
      const streamMetrics = (modelMetrics = null) => includeStreamMetrics ? ({
        backendTtftMs: forwarding.firstChunkAt === null ? null : forwarding.firstChunkAt - requestStartedAt,
        backendChunkCount: forwarding.count,
        backendForwardAverageMs: forwarding.count ? forwarding.totalForwardMs / forwarding.count : 0,
        backendForwardMaxMs: forwarding.maxForwardMs,
        backendWriteAverageMs: forwarding.count ? forwarding.totalWriteMs / forwarding.count : 0,
        backendWriteMaxMs: forwarding.maxWriteMs,
        backendBackpressureMs: forwarding.backpressureMs,
        backendPreModelMs,
        ...(modelMetrics || {})
      }) : undefined;

      const emitDone = (text, modelMetrics = null) => {
        captureMemoryFacts(); // success point: store silently, nothing to render
        return emit({
          type: 'done', text, model, provider: activeProvider.label,
          research: finalPayload.research, sources: finalPayload.sources,
          ...(includeStreamMetrics ? { metrics: streamMetrics(modelMetrics) } : {})
        });
      };

      try {
        if (generator) {
          backendPreModelMs = performance.now() - requestStartedAt;
          const stream = generator.generateStream([
            { role: 'system', content: built.systemPrompt },
            ...modelMessages
          ], {
            signal: requestAbortController.signal,
            model,
            onChunk: () => { forwarding.upstreamReceivedAt = performance.now(); }
          });
          for await (const chunk of stream) {
            await handleChunk(chunk, forwarding.upstreamReceivedAt);
          }
          const finished = stream.finalPayload || { text: '' };
          emitDone(finished.text, finished.metrics);
          response.end();
          researchStatuses.delete(researchRequestId);
          return;
        }

        if (client && activeProvider.apiStyle === 'chat-completions') {
          backendPreModelMs = performance.now() - requestStartedAt;
          const stream = await client.chat.completions.create({
            model,
            messages: [
              { role: 'system', content: built.systemPrompt },
              ...modelMessages
            ],
            stream: true
          });
          let text = '';
          for await (const part of stream) {
            const delta = part.choices?.[0]?.delta?.content;
            if (typeof delta !== 'string' || !delta) continue;
            const upstreamReceivedAt = performance.now();
            text += delta;
            await handleChunk(delta, upstreamReceivedAt);
          }
          if (!text.trim()) throw new Error('The model returned an empty response.');
          emitDone(text);
          response.end();
          researchStatuses.delete(researchRequestId);
          return;
        }

        if (!client || activeProvider.apiStyle !== 'responses') {
          throw new Error(`${activeProvider.label} has no compatible generation path on this server.`);
        }
        backendPreModelMs = performance.now() - requestStartedAt;
        const stream = await client.responses.create({ model, instructions: built.systemPrompt, input: modelMessages, stream: true });
        let text = '';
        for await (const event of stream) {
          if (event.type === 'response.output_text.delta' && typeof event.delta === 'string') {
            const upstreamReceivedAt = performance.now();
            text += event.delta;
            await handleChunk(event.delta, upstreamReceivedAt);
          }
        }
        if (!text.trim()) throw new Error('The model returned an empty response.');
        emitDone(text);
        response.end();
        researchStatuses.delete(researchRequestId);
        return;
      } catch (error) {
        researchStatuses.delete(researchRequestId);
        if (requestAbortController.signal.aborted || response.destroyed) return;
        // Classify before emitting: cloud failures arrive as raw SDK/fetch
        // errors, so map them to fixed, safe copy (401/402/404/429/5xx/network/
        // timeout). The code/status ride along in the error frame so the shared
        // notification system can pick the right wording — raw backend text
        // and any secret stay server-side.
        const mapped = error instanceof AIProviderError
          ? error
          : (provider === 'groq' ? toGroqProviderError(error)
            : provider === 'gemini' ? toGeminiProviderError(error)
            : null);
        // Record BEFORE emitting: this path used to log nothing at all, so
        // the UI's (streaming) 429s were invisible server-side. Same
        // sanitized fields as the JSON path; a provider-requested delay
        // arms the gate here too.
        recordProviderFailure({ transport: 'stream', mapped, error });
        const humanMessage = mapped
          ? mapped.message
          : (error?.message || 'The AI stream ended unexpectedly.');
        const streamRetryAfter = retryAfterFromMeta(mapped?.meta);
        emit({
          type: 'error',
          error: humanMessage,
          ...(mapped ? { code: mapped.code, status: mapped.status } : {}),
          ...(streamRetryAfter !== null ? { retryAfter: streamRetryAfter } : {})
        });
        response.end();
        return;
      }
    }

    if (generator) {
      const result = await generator.generate([
        { role: 'system', content: built.systemPrompt },
        ...modelMessages
      ], { signal: requestAbortController.signal, model });
      researchStatuses.delete(researchRequestId);
      captureMemoryFacts(); // success point: store silently, nothing to render
      return response.json({ text: result.text, provider: result.provider, model: result.model, streaming: false, research: { status: research.status, attempted: research.attempted, available: research.available, retrievedAt: research.retrievedAt, supplier: research.supplier ?? null }, sources: research.sources });
    }

    if (client && activeProvider.apiStyle === 'chat-completions') {
      const result = await client.chat.completions.create({
        model,
        messages: [
          { role: 'system', content: built.systemPrompt },
          ...modelMessages
        ]
      });
      const text = result.choices?.[0]?.message?.content?.trim();
      if (!text) throw new Error('The model returned an empty response.');
      researchStatuses.delete(researchRequestId);
      captureMemoryFacts(); // success point: store silently, nothing to render
      return response.json({ text, provider: activeProvider.label, model, streaming: false, research: { status: research.status, attempted: research.attempted, available: research.available, retrievedAt: research.retrievedAt, supplier: research.supplier ?? null }, sources: research.sources });
    }

    if (!client || activeProvider.apiStyle !== 'responses') {
      throw new Error(`${activeProvider.label} has no compatible generation path on this server.`);
    }
    const result = await client.responses.create({ model, instructions: built.systemPrompt, input: modelMessages });
    if (!result.output_text?.trim()) throw new Error('The model returned an empty response.');
    researchStatuses.delete(researchRequestId);
    captureMemoryFacts(); // success point: store silently, nothing to render
    return response.json({ text: result.output_text, provider: activeProvider.label, model, streaming: false, research: { status: research.status, attempted: research.attempted, available: research.available, retrievedAt: research.retrievedAt, supplier: research.supplier ?? null }, sources: research.sources });
  } catch (error) {
    researchStatuses.delete(researchRequestId);
    if (error instanceof AIProviderError) {
      recordProviderFailure({ transport: 'json', mapped: error, error });
      const jsonRetryAfter = retryAfterFromMeta(error.meta);
      if (jsonRetryAfter !== null) response.set('Retry-After', String(jsonRetryAfter));
      return response.status(error.status).json({ code: error.code, error: error.message, ...(jsonRetryAfter !== null ? { retryAfter: jsonRetryAfter } : {}) });
    }
    if (provider === 'groq' || provider === 'gemini') {
      // Cloud failures are mapped to fixed copy with a classified code; the
      // diagnostic line records the sanitized provenance (status, upstream
      // tokens, retry timing, request id — never raw text, never the key)
      // and the code still rides the response for the shared UI copy.
      const mapped = provider === 'groq'
        ? toGroqProviderError(error)
        : toGeminiProviderError(error);
      recordProviderFailure({ transport: 'json', mapped, error });
      const jsonRetryAfter = retryAfterFromMeta(mapped.meta);
      if (jsonRetryAfter !== null) response.set('Retry-After', String(jsonRetryAfter));
      return response.status(mapped.status).json({ code: mapped.code, error: mapped.message, ...(jsonRetryAfter !== null ? { retryAfter: jsonRetryAfter } : {}) });
    }
    if (provider === 'ollama') {
      console.error('Ollama generation error:', error?.message || 'Unknown local generation error');
      return response.status(502).json({ code: 'OLLAMA_GENERATION_ERROR', error: 'Local AI could not generate a response. Check the configured Ollama model and try again.' });
    }
    const status = error?.status || error?.response?.status || 502;
    const code = error?.code || error?.error?.code;
    const providerMessage = error?.error?.message || error?.message || 'Unknown API error';
    console.error(`${activeProvider.label} generation error:`, providerMessage);

    if (status === 401 || code === 'invalid_api_key') {
      return response.status(401).json({ error: `Your ${activeProvider.label} API key was rejected. Check ${provider === 'groq' ? 'GROQ_API_KEY' : 'the provider key'} in .env and restart WHYspace.` });
    }
    if (status === 429 || code === 'rate_limit_exceeded') {
      return response.status(429).json({ error: `${activeProvider.label} rate limit reached. Please wait a moment and try again.` });
    }
    if (status === 404) {
      return response.status(502).json({ error: `${activeProvider.label} model "${model}" is unavailable. Check the configured model and provider account.` });
    }
    return response.status(status >= 400 && status < 600 ? status : 502).json({
      error: `${activeProvider.label} request failed. Please try again.`
    });
  }
});

// --- Orbit Agents (Phase 1) ------------------------------------------------
// Persistent research tasks in SQLite + a separate local worker process.
// Set ORBIT_WORKER=0 to disable worker spawning (used by tests).
const orbitDbPath = process.env.ORBIT_DB || path.join(process.env.ORBIT_DATA_DIR || 'data', 'orbit.db');
mkdirSync(path.dirname(orbitDbPath), { recursive: true });
const orbitStore = createTaskStore({ dbPath: orbitDbPath });
// Orbit's PLANNER runs in this process. It uses the same Groq client and
// the same GROQ_API_KEY as chat, pinned to Orbit's own model (./orbit/
// model.mjs) — normal Chat's provider/model selection is untouched. With no
// key configured this is `null`, which makes the planner fall back to its
// deterministic plan (labelled as such) instead of guessing a model.
const orbitModel = createOrbitModel();
app.use('/api/orbit', createOrbitRouter({
  store: orbitStore,
  generate: orbitModel ? orbitGenerate(orbitModel) : null,
  // Open to every visitor: accounts keep their identity, anonymous visitors
  // receive a guest session on first contact. Tasks stay owner-scoped.
  ensureOwner: auth.ensureGuest
}));

let orbitWorkerProcess = null;
let orbitShuttingDown = false;
const orbitWorkerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), 'orbit', 'worker.mjs');
const startOrbitWorker = () => {
  if (process.env.ORBIT_WORKER === '0' || orbitShuttingDown) return;
  orbitWorkerProcess = spawn(process.execPath, [orbitWorkerPath], {
    stdio: ['ignore', 'inherit', 'inherit'],
    env: { ...process.env, ORBIT_DB: orbitDbPath }
  });
  orbitWorkerProcess.on('exit', (code, signal) => {
    if (orbitShuttingDown) return;
    console.warn(`[orbit worker] exited (code ${code}, signal ${signal || 'none'}). Restarting in 3 seconds.`);
    setTimeout(startOrbitWorker, 3000);
  });
};
startOrbitWorker();
const orbitShutdown = () => {
  orbitShuttingDown = true;
  if (orbitWorkerProcess && orbitWorkerProcess.exitCode === null) orbitWorkerProcess.kill();
};
process.once('SIGINT', orbitShutdown);
process.once('SIGTERM', orbitShutdown);
// --- End Orbit Agents ------------------------------------------------------

// --- Creator Studio (Phase 1) ----------------------------------------------
// Provider-independent generation jobs. Everything lives under data/ (git-
// ignored): one SQLite job store plus an output directory for real files
// (png / pptx / pdf). The service runs jobs in-process (no second worker
// process needed: generations are short-lived HTTP calls or local writers)
// and fails any job interrupted by a restart with an explicit message.
const studioDataDir = process.env.WHYSPACE_DATA_DIR || 'data';
const studioDbPath = path.join(studioDataDir, 'studio.db');
const studioOutputDir = path.join(studioDataDir, 'studio');
mkdirSync(studioOutputDir, { recursive: true });
const studioStore = createJobStore({ dbPath: studioDbPath });
const studioRegistry = createProviderRegistry({ env: process.env });
const studioService = createGenerationService({
  store: studioStore,
  registry: studioRegistry,
  outputDir: studioOutputDir,
  // Image providers can be slow on a cold connection; local writers are
  // near-instant. Either way a job can never hang forever.
  timeoutMs: Number(process.env.STUDIO_GENERATION_TIMEOUT_MS) || 120_000
});
app.use('/api/studio', createStudioRouter({
  store: studioStore,
  service: studioService,
  registry: studioRegistry,
  ensureOwner: auth.ensureGuest,
  limit: studioLimit
}));
process.once('SIGINT', () => { try { studioStore.close(); } catch { /* already closed */ } });
process.once('SIGTERM', () => { try { studioStore.close(); } catch { /* already closed */ } });
if (studioService.recoveredCount) {
  console.warn(`[studio] ${studioService.recoveredCount} interrupted generation job(s) marked failed after restart.`);
}
// --- End Creator Studio -----------------------------------------------------


// Loopback by default: the API has no network-level authentication, so only
// this machine may reach it. WHYSPACE_HOST=0.0.0.0 opts in (see .env.example).
const listenHost = resolveHost();

const startServer = (listenPort) => {
  const server = app.listen(listenPort, listenHost, () => {
    port = listenPort;
    console.log(`WHYspace is running at http://${displayHost(listenHost)}:${listenPort} using ${activeProvider.label} (${model})`);
    // Boot health comes from the SAME registry checker the settings UI uses —
    // for cloud providers that means one cached official model listing, which
    // also confirms the selected model exists for this account.
    const entry = providerRegistry.get(provider);
    const aiHealth = entry?.checkHealth
      ? Promise.resolve().then(() => entry.checkHealth({ model }))
      : Promise.resolve({ provider: activeProvider.label, model, status: client ? 'ONLINE' : 'OFFLINE' });
    aiHealth.then((health) => {
      console.log(`AI Provider: ${health.provider}; Model: ${health.model}; Status: ${health.status}`);
      if (health.message) console.log(health.message);
    });
    // Key configured or not — never the key itself.
    console.log(`Google Gemini: ${geminiConfig.configured
      ? `GEMINI_API_KEY configured (model ${geminiConfig.model})`
      : 'GEMINI_API_KEY not set — add it to .env to enable Google Gemini'}`);
    console.log(`Groq: ${groqConfig.configured
      ? `GROQ_API_KEY configured (model ${groqConfig.model})`
      : 'GROQ_API_KEY not set — add it to .env to enable Groq'}`);
    console.log(`Orbit: ${orbitModel
      ? `${ORBIT_PROVIDER_LABEL} model ${ORBIT_MODEL_ID} (planner; report writing runs in the worker)`
      : `${ORBIT_KEY_ENV} not set — the Orbit planner uses its deterministic fallback plan and report tasks fail honestly, with no fallback model`}`);
    searchProvider.healthCheck().then((health) => {
      console.log(`Web Search: ${health.status} (Tavily; ${health.mode === 'AUTHENTICATED' ? 'authenticated' : 'API key not configured'})`);
      if (health.error) console.log(health.error);
    });
  });

  server.on('error', (error) => {
    if (error.code === 'EADDRINUSE' && requestedPort === 3000 && listenPort === requestedPort) {
      console.warn(`Port ${listenPort} is already in use. Trying port ${listenPort + 1}.`);
      startServer(listenPort + 1);
      return;
    }

    console.error(`WHYspace could not start on port ${listenPort}. Stop the process using that port or set PORT in .env.`);
    process.exitCode = 1;
  });
};

startServer(requestedPort);
