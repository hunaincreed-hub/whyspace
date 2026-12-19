// Conversation Context Engine (Phase 4.1).
//
// This module decides exactly which prior messages travel with a generate
// request. It is PURE (no I/O, no DOM, no provider knowledge) so `node --test`
// can cover it and so the same rules apply to every provider branch in
// server.mjs — the streaming path, the non-streaming path, and all three
// providers receive the identical fitted history.
//
// Two stages, called from /api/generate:
//
//   1. normalizeConversationMessages(raw)  — early, before the prompt is
//      extracted: keep only user/assistant text, trim, drop empties, collapse
//      consecutive duplicate messages (duplicate-injection guard), and retain
//      only the most recent MAX_CONTEXT_MESSAGES.
//
//   2. fitMessagesToContextBudget(messages, opts) — late, once the system
//      prompt and research evidence sizes are known: drop the OLDEST messages
//      until the history fits the selected model's context window, always
//      keeping the current prompt. Budgets come from the provider registry
//      (contextWindowTokens / outputReserveTokens) — this file never names a
//      provider, so a new registry entry automatically gets correct behavior.
//
// What is deliberately NOT here: memory, summarization, search, provider
// routing. Context is built ONLY from the request payload — never from a
// shared store — so one user's history can never leak into another's request.

// ~4 characters per token is the usual English prose ratio; used only to
// convert between the token budgets the registry reports and the character
// counts the payload carries.
const CHARS_PER_TOKEN = 4;
// Role label + JSON framing per message, counted toward the budget so a
// conversation of many small messages cannot quietly exceed the window.
// Exported (Phase 4.4) so the Intelligent Context Builder counts message
// cost with EXACTLY this number — one definition, no drift between the
// fit stage and the builder's own feasibility checks.
export const MESSAGE_OVERHEAD_CHARS = 16;
// Safety margin: reserve this fraction of the window for tokenization slop,
// provider-side framing, and anything else not measured exactly here.
const SAFETY_MARGIN_RATIO = 0.1;
// Fallback when a registry entry carries no contextWindowTokens (legacy or
// future entries): the smallest window we know how to honor safely.
const DEFAULT_CONTEXT_WINDOW_TOKENS = 4096;
const DEFAULT_OUTPUT_RESERVE_TOKENS = 1024;
// Never fit the history down to nothing: the current prompt must survive even
// if the computed budget is pathologically small.
const MIN_HISTORY_TOKENS = 128;
// Recent-turn cap applied before the token budget (matches the pre-4.1
// behavior of .slice(-24) so normal multi-turn chats are unaffected).
const MAX_CONTEXT_MESSAGES = 24;

export const estimateTokens = (text) => Math.ceil(String(text ?? '').length / CHARS_PER_TOKEN);

const positiveInt = (value, fallback) => {
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : fallback;
};

// Stage 1: structural normalization + duplicate-injection guard + recency cap.
// Returns NEW { role, content } objects (extra client fields are not
// forwarded). Non-array input yields [] so callers never special-case.
export const normalizeConversationMessages = (rawMessages, { maxMessages = MAX_CONTEXT_MESSAGES } = {}) => {
  if (!Array.isArray(rawMessages)) return [];
  const normalized = [];
  for (const message of rawMessages) {
    const role = message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = String(message?.content || '').trim();
    if (!content) continue;
    // Collapse an immediately repeated message (same role + same text): a
    // double-send or a duplicated placeholder must reach the model once.
    // Non-consecutive repeats are legitimate ("the same question again") and
    // are kept.
    const previous = normalized[normalized.length - 1];
    if (previous && previous.role === role && previous.content === content) continue;
    normalized.push({ role, content });
  }
  if (normalized.length <= maxMessages) return normalized;
  return normalized.slice(-maxMessages);
};

// Stage 2: fit the normalized history into the model's context window.
//
//   reservedTokens = system prompt + research evidence + output reserve +
//                    safety margin
//   historyBudget  = window - reservedTokens (floored at MIN_HISTORY_TOKENS)
//
// Oldest messages are dropped first; the LAST message (the current prompt) is
// always kept, even when it alone exceeds the budget — a request without its
// question is useless. `evidenceContent` is the untrusted search-evidence
// message appended AFTER the history by the caller, so it must be reserved
// here to keep prompt + history + evidence + reply inside the window.

// The ONE history-budget formula (Phase 4.4): exported so the Intelligent
// Context Builder can run the same feasibility arithmetic BEFORE fitting —
// the builder and the fitter can never disagree about what fits.
// Returns the history budget in TOKENS for the given window/reservations.
export const estimateHistoryBudget = ({
  contextWindowTokens,
  outputReserveTokens,
  systemPrompt = '',
  evidenceContent = ''
} = {}) => {
  const windowTokens = positiveInt(contextWindowTokens, DEFAULT_CONTEXT_WINDOW_TOKENS);
  const outputReserve = positiveInt(outputReserveTokens, DEFAULT_OUTPUT_RESERVE_TOKENS);
  const reservedTokens = estimateTokens(systemPrompt)
    + estimateTokens(evidenceContent)
    + outputReserve
    + Math.ceil(windowTokens * SAFETY_MARGIN_RATIO);
  return Math.max(MIN_HISTORY_TOKENS, windowTokens - reservedTokens);
};

export const fitMessagesToContextBudget = (messages, {
  contextWindowTokens,
  outputReserveTokens,
  systemPrompt = '',
  evidenceContent = ''
} = {}) => {
  if (!Array.isArray(messages) || messages.length === 0) return [];
  const historyBudgetTokens = estimateHistoryBudget({ contextWindowTokens, outputReserveTokens, systemPrompt, evidenceContent });
  const historyBudgetChars = historyBudgetTokens * CHARS_PER_TOKEN;

  const kept = [];
  let usedChars = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    // Defensive re-check: stage 1 already guarantees this, but the budget
    // stage must never forward an unexpected role or empty payload either.
    const role = message?.role;
    if (role !== 'user' && role !== 'assistant') continue;
    const content = String(message?.content || '').trim();
    if (!content) continue;
    const cost = content.length + MESSAGE_OVERHEAD_CHARS;
    // kept.length > 0 => the final message is exempt: always keep the prompt.
    if (kept.length > 0 && usedChars + cost > historyBudgetChars) break;
    // Stage 1 already guaranteed user/assistant roles; pass them through.
    kept.unshift({ role, content });
    usedChars += cost;
  }
  return kept;
};
